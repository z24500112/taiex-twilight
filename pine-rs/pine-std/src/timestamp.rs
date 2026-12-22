// SPDX-License-Identifier: AGPL-3.0-only

//! `timestamp("…")` (`web/src/pine-timestamp.ts`): the date strings V8's
//! `Date.parse` reads, ISO first and the legacy heuristics after, a string
//! without an offset taken as UTC.
//!
//! The parser follows V8's `src/date/dateparser-inl.h`: tokens (numbers,
//! signs, words of which the first three letters count), an ISO date-time
//! first, and what is left read as day, time and zone components.

use pine_vm::value::{is_js_space, js_trim};

/// The outcome of `Date.parse`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Parsed {
    /// Milliseconds since the epoch, NaN for a string it cannot read.
    Time(f64),
    /// A valid date without a zone: local time, which depends on the
    /// machine (no string a script writes should reach it).
    Local,
}

impl Parsed {
    pub fn is_nan(self) -> bool {
        matches!(self, Parsed::Time(t) if t.is_nan())
    }
}

/// `parsePineTimestampString(text, version)`; `version`: the compile-time
/// check of v6 also refuses `YYYY-MM-DDTHH:MMZ`.
pub fn parse_string(text: &str, version: Option<u32>) -> Parsed {
    let text = js_trim(text);
    if version == Some(6) && iso_utc(text) {
        return Parsed::Time(f64::NAN);
    }
    if ends_with_offset(text) || ends_with_zone(text) {
        return date_parse(text);
    }
    // `text.replace(/\s+/, 'T') + 'Z'`.
    let mut iso = String::with_capacity(text.len() + 1);
    match text.find(is_js_space) {
        Some(i) => {
            iso.push_str(&text[..i]);
            iso.push('T');
            iso.push_str(text[i..].trim_start_matches(is_js_space));
        }
        None => iso.push_str(text),
    }
    iso.push('Z');
    match date_parse(&iso) {
        Parsed::Time(t) if t.is_nan() => date_parse(&format!("{text} UTC")),
        parsed => parsed,
    }
}

/// `/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/i`.
fn iso_utc(text: &str) -> bool {
    let b = text.as_bytes();
    let digits =
        |i: usize, n: usize| b.len() >= i + n && b[i..i + n].iter().all(u8::is_ascii_digit);
    let at = |i: usize, c: u8| b.get(i).is_some_and(|x| x.eq_ignore_ascii_case(&c));
    if !(digits(0, 4)
        && at(4, b'-')
        && digits(5, 2)
        && at(7, b'-')
        && digits(8, 2)
        && at(10, b'T')
        && digits(11, 2)
        && at(13, b':')
        && digits(14, 2))
    {
        return false;
    }
    let mut i = 16;
    if at(i, b':') {
        if !digits(i + 1, 2) {
            return false;
        }
        i += 3;
        if at(i, b'.') {
            let n = b[i + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
            if n == 0 {
                return false;
            }
            i += 1 + n;
        }
    }
    at(i, b'Z') && i + 1 == b.len()
}

/// `/(?:z|[+-]\d{2}:?\d{2})$/i`.
fn ends_with_offset(text: &str) -> bool {
    let b = text.as_bytes();
    if b.last().is_some_and(|c| c.eq_ignore_ascii_case(&b'z')) {
        return true;
    }
    let tail = |shape: &[u8]| {
        b.len() >= shape.len()
            && b[b.len() - shape.len()..]
                .iter()
                .zip(shape)
                .all(|(c, s)| match s {
                    b'+' => matches!(c, b'+' | b'-'),
                    b'0' => c.is_ascii_digit(),
                    s => c == s,
                })
    };
    tail(b"+0000") || tail(b"+00:00")
}

/// `/\b(?:GMT|UTC)(?:[+-]\d{1,4}(?::\d{2})?)?$|\s(?:[ECMP][DS]T|UT)$/i`.
fn ends_with_zone(text: &str) -> bool {
    let upper = text.to_ascii_uppercase();
    let b = upper.as_bytes();
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    for i in 0..b.len() {
        let rest = &b[i..];
        if (rest.starts_with(b"GMT") || rest.starts_with(b"UTC")) && (i == 0 || !word(b[i - 1])) {
            let mut r = &rest[3..];
            if r.is_empty() {
                return true;
            }
            if !matches!(r[0], b'+' | b'-') {
                continue;
            }
            r = &r[1..];
            let n = r.iter().take_while(|c| c.is_ascii_digit()).count();
            if !(1..=4).contains(&n) {
                continue;
            }
            r = &r[n..];
            if r.is_empty() || r.len() == 3 && r[0] == b':' && r[1..].iter().all(u8::is_ascii_digit)
            {
                return true;
            }
        }
    }
    let zone = |n: usize| {
        upper.len() > n
            && upper.is_char_boundary(upper.len() - n)
            && upper[..upper.len() - n].ends_with(is_js_space)
    };
    (zone(3) && {
        let z = &b[b.len() - 3..];
        matches!(z[0], b'E' | b'C' | b'M' | b'P') && matches!(z[1], b'D' | b'S') && z[2] == b'T'
    }) || (zone(2) && upper.ends_with("UT"))
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Word {
    Month(i64),
    AmPm(i64),
    Zone(i64),
    /// `T`.
    Separator,
    Garbage,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Token {
    Invalid,
    Unknown,
    Number(i64, usize),
    Symbol(u8),
    White,
    /// The word and its length.
    Word(Word, usize),
    End,
}

impl Token {
    fn sign(self) -> Option<i64> {
        match self {
            Token::Symbol(b'+') => Some(1),
            Token::Symbol(b'-') => Some(-1),
            _ => None,
        }
    }

    fn fixed(self, n: usize) -> Option<i64> {
        match self {
            Token::Number(v, len) if len == n => Some(v),
            _ => None,
        }
    }

    /// `IsKeywordZ`: `Z` alone.
    fn is_z(self) -> bool {
        matches!(self, Token::Word(Word::Zone(0), 1))
    }
}

fn keyword(first: &[u32; 3], len: usize) -> Word {
    const TABLE: &[(&str, Word)] = &[
        ("jan", Word::Month(1)),
        ("feb", Word::Month(2)),
        ("mar", Word::Month(3)),
        ("apr", Word::Month(4)),
        ("may", Word::Month(5)),
        ("jun", Word::Month(6)),
        ("jul", Word::Month(7)),
        ("aug", Word::Month(8)),
        ("sep", Word::Month(9)),
        ("oct", Word::Month(10)),
        ("nov", Word::Month(11)),
        ("dec", Word::Month(12)),
        ("am", Word::AmPm(0)),
        ("pm", Word::AmPm(12)),
        ("ut", Word::Zone(0)),
        ("utc", Word::Zone(0)),
        ("z", Word::Zone(0)),
        ("gmt", Word::Zone(0)),
        ("cdt", Word::Zone(-5)),
        ("cst", Word::Zone(-6)),
        ("edt", Word::Zone(-4)),
        ("est", Word::Zone(-5)),
        ("mdt", Word::Zone(-6)),
        ("mst", Word::Zone(-7)),
        ("pdt", Word::Zone(-7)),
        ("pst", Word::Zone(-8)),
        ("t", Word::Separator),
    ];
    for (text, word) in TABLE {
        let mut chars = [0u32; 3];
        for (slot, c) in chars.iter_mut().zip(text.bytes()) {
            *slot = u32::from(c);
        }
        if chars == *first && (len <= 3 || matches!(word, Word::Month(_))) {
            return *word;
        }
    }
    Word::Garbage
}

struct Scanner {
    text: Vec<u16>,
    at: usize,
    current: Token,
}

impl Scanner {
    fn new(text: &str) -> Scanner {
        let mut s = Scanner {
            text: text.encode_utf16().collect(),
            at: 0,
            current: Token::End,
        };
        s.current = s.scan();
        s
    }

    fn unit(&self) -> u32 {
        self.text.get(self.at).copied().map_or(0, u32::from)
    }

    fn is_space(&self) -> bool {
        char::from_u32(self.unit()).is_some_and(is_js_space) && self.at < self.text.len()
    }

    fn peek(&self) -> Token {
        self.current
    }

    fn next(&mut self) -> Token {
        let token = self.current;
        self.current = self.scan();
        token
    }

    fn skip(&mut self, symbol: u8) -> bool {
        if self.current == Token::Symbol(symbol) {
            self.next();
            true
        } else {
            false
        }
    }

    /// Text in parentheses, nested ones included.
    fn skip_parentheses(&mut self) -> bool {
        if self.unit() != u32::from(b'(') {
            return false;
        }
        let mut balance = 0;
        loop {
            match self.unit() {
                0x28 => balance += 1,
                0x29 => balance -= 1,
                _ => {}
            }
            self.at += 1;
            if balance <= 0 || self.at >= self.text.len() {
                return true;
            }
        }
    }

    fn scan(&mut self) -> Token {
        if self.at >= self.text.len() {
            return Token::End;
        }
        let start = self.at;
        let c = self.unit();
        if (0x30..=0x39).contains(&c) {
            while self.unit() == 0x30 {
                self.at += 1;
            }
            let (mut n, mut i) = (0i64, 0);
            while (0x30..=0x39).contains(&self.unit()) {
                if i < 9 {
                    n = n * 10 + i64::from(self.unit() - 0x30);
                }
                i += 1;
                self.at += 1;
            }
            return Token::Number(n, self.at - start);
        }
        for symbol in [b':', b'-', b'+', b'.', b')'] {
            if c == u32::from(symbol) {
                self.at += 1;
                return Token::Symbol(symbol);
            }
        }
        if c >= 0x41 && !self.is_space() {
            let mut first = [0u32; 3];
            let mut len = 0;
            while self.unit() >= 0x41 && !self.is_space() {
                if len < 3 {
                    let c = self.unit();
                    first[len] = if (0x41..=0x5a).contains(&c) {
                        c + 32
                    } else {
                        c
                    };
                }
                len += 1;
                self.at += 1;
            }
            return Token::Word(keyword(&first, len), len);
        }
        if self.is_space() {
            while self.is_space() {
                self.at += 1;
            }
            return Token::White;
        }
        if self.skip_parentheses() {
            return Token::Unknown;
        }
        self.at += 1;
        Token::Unknown
    }
}

fn between(n: i64, low: i64, high: i64) -> bool {
    (low..=high).contains(&n)
}

#[derive(Default)]
struct Day {
    parts: Vec<i64>,
    month: Option<i64>,
    iso: bool,
}

impl Day {
    fn add(&mut self, n: i64) -> bool {
        if self.parts.len() < 3 {
            self.parts.push(n);
            true
        } else {
            false
        }
    }

    fn date(&self) -> Option<(i64, i64, i64)> {
        if self.parts.is_empty() {
            return None;
        }
        // The missing components are 1 before they are counted.
        let mut p = [1; 3];
        p[..self.parts.len()].copy_from_slice(&self.parts);
        let day = |n: i64| between(n, 1, 31);
        let (mut year, month, date) = match self.month {
            None if self.iso || !day(p[0]) => (p[0], p[1], p[2]),
            None => (p[2], p[0], p[1]),
            Some(month) if !day(p[0]) => (p[0], month, p[1]),
            Some(month) => (p[1], month, p[0]),
        };
        if !self.iso {
            if between(year, 0, 49) {
                year += 2000;
            } else if between(year, 50, 99) {
                year += 1900;
            }
        }
        (between(month, 1, 12) && day(date)).then_some((year, month - 1, date))
    }
}

#[derive(Default)]
struct Time {
    parts: Vec<i64>,
    half: Option<i64>,
}

impl Time {
    fn add(&mut self, n: i64) -> bool {
        if self.parts.len() < 4 {
            self.parts.push(n);
            true
        } else {
            false
        }
    }

    fn finish(&mut self, n: i64) {
        self.add(n);
        while self.add(0) {}
    }

    fn expects(&self, n: i64) -> bool {
        match self.parts.len() {
            1 | 2 => between(n, 0, 59),
            3 => between(n, 0, 999),
            _ => false,
        }
    }

    fn milliseconds(&self) -> Option<i64> {
        let mut p = [0; 4];
        p[..self.parts.len()].copy_from_slice(&self.parts);
        if let Some(half) = self.half {
            if !between(p[0], 0, 12) {
                return None;
            }
            p[0] = p[0] % 12 + half;
        }
        let valid = between(p[0], 0, 23)
            && between(p[1], 0, 59)
            && between(p[2], 0, 59)
            && between(p[3], 0, 999);
        if !valid && (p[0] != 24 || p[1] > 0 || p[2] > 0 || p[3] > 0) {
            return None;
        }
        Some(((p[0] * 60 + p[1]) * 60 + p[2]) * 1000 + p[3])
    }
}

#[derive(Default)]
struct Offset {
    sign: Option<i64>,
    hour: Option<i64>,
    minute: Option<i64>,
}

impl Offset {
    fn set(&mut self, hours: i64) {
        self.sign = Some(if hours < 0 { -1 } else { 1 });
        self.hour = Some(hours.abs());
        self.minute = Some(0);
    }

    fn expects(&self, n: i64) -> bool {
        self.hour.is_some() && self.minute.is_none() && between(n, 0, 59)
    }

    fn is_utc(&self) -> bool {
        self.hour == Some(0) && self.minute == Some(0)
    }
}

/// `ReadMilliseconds`: the three most significant digits.
fn milliseconds(n: i64, len: usize) -> i64 {
    match len {
        1 => n * 100,
        2 => n * 10,
        _ => n / 10i64.pow(len.min(9) as u32 - 3),
    }
}

/// `ParseES5DateTime`: what the legacy parser goes on with.
fn parse_iso(s: &mut Scanner, day: &mut Day, time: &mut Time, zone: &mut Offset) -> Token {
    if let Some(sign) = s.peek().sign() {
        // Handed back to the legacy parser if it is not used.
        let token = s.next();
        let Some(year) = s.peek().fixed(6) else {
            return token;
        };
        s.next();
        if sign < 0 && year == 0 {
            return token;
        }
        day.add(sign * year);
    } else if let Some(year) = s.peek().fixed(4) {
        s.next();
        day.add(year);
    } else {
        return s.next();
    }
    if s.skip(b'-') {
        match s.peek().fixed(2) {
            Some(m) if between(m, 1, 12) => day.add(m),
            _ => return s.next(),
        };
        s.next();
        if s.skip(b'-') {
            match s.peek().fixed(2) {
                Some(d) if between(d, 1, 31) => day.add(d),
                _ => return s.next(),
            };
            s.next();
        }
    }
    if !matches!(s.peek(), Token::Word(Word::Separator, _)) {
        if s.peek() != Token::End {
            return s.next();
        }
    } else {
        s.next();
        let Some(hour) = s.peek().fixed(2).filter(|h| between(*h, 0, 24)) else {
            return Token::Invalid;
        };
        s.next();
        time.add(hour);
        let last = if hour == 24 { 0 } else { 59 };
        if !s.skip(b':') {
            return Token::Invalid;
        }
        let Some(minute) = s.peek().fixed(2).filter(|m| between(*m, 0, last)) else {
            return Token::Invalid;
        };
        s.next();
        time.add(minute);
        if s.skip(b':') {
            let Some(second) = s.peek().fixed(2).filter(|x| between(*x, 0, last)) else {
                return Token::Invalid;
            };
            s.next();
            time.add(second);
            if s.skip(b'.') {
                let Token::Number(n, len) = s.peek() else {
                    return Token::Invalid;
                };
                if hour == 24 && n > 0 {
                    return Token::Invalid;
                }
                s.next();
                time.add(milliseconds(n, len));
            }
        }
        if s.peek().is_z() {
            s.next();
            zone.set(0);
        } else if let Some(sign) = s.peek().sign() {
            s.next();
            zone.sign = Some(sign);
            if let Some(n) = s.peek().fixed(4) {
                s.next();
                if !between(n / 100, 0, 23) || !between(n % 100, 0, 59) {
                    return Token::Invalid;
                }
                zone.hour = Some(n / 100);
                zone.minute = Some(n % 100);
            } else {
                let Some(h) = s.peek().fixed(2).filter(|h| between(*h, 0, 23)) else {
                    return Token::Invalid;
                };
                s.next();
                zone.hour = Some(h);
                if !s.skip(b':') {
                    return Token::Invalid;
                }
                let Some(m) = s.peek().fixed(2).filter(|m| between(*m, 0, 59)) else {
                    return Token::Invalid;
                };
                s.next();
                zone.minute = Some(m);
            }
        }
        if s.peek() != Token::End {
            return Token::Invalid;
        }
    }
    if zone.hour.is_none() && time.parts.is_empty() {
        zone.set(0);
    }
    day.iso = true;
    Token::End
}

/// V8's `Date.parse`.
pub fn date_parse(text: &str) -> Parsed {
    const BAD: Parsed = Parsed::Time(f64::NAN);
    let mut s = Scanner::new(text);
    let (mut day, mut time, mut zone) = (Day::default(), Time::default(), Offset::default());
    let mut token = parse_iso(&mut s, &mut day, &mut time, &mut zone);
    if token == Token::Invalid {
        return BAD;
    }
    let mut read_number = !day.parts.is_empty();
    while token != Token::End {
        match token {
            Token::Number(n, _) => {
                read_number = true;
                if s.skip(b':') {
                    if s.skip(b':') {
                        if !time.parts.is_empty() {
                            return BAD;
                        }
                        time.add(n);
                        time.add(0);
                    } else {
                        if !time.add(n) {
                            return BAD;
                        }
                        s.skip(b'.');
                    }
                } else if s.skip(b'.') && time.expects(n) {
                    time.add(n);
                    let Token::Number(ms, len) = s.peek() else {
                        return BAD;
                    };
                    s.next();
                    time.finish(milliseconds(ms, len));
                } else if zone.expects(n) {
                    zone.minute = Some(n);
                } else if time.expects(n) {
                    time.finish(n);
                    let next = s.peek();
                    if !matches!(next, Token::End | Token::White)
                        && !next.is_z()
                        && next.sign().is_none()
                    {
                        return BAD;
                    }
                } else {
                    if !day.add(n) {
                        return BAD;
                    }
                    s.skip(b'-');
                }
            }
            Token::Word(word, _) => match word {
                Word::AmPm(half) if !time.parts.is_empty() => time.half = Some(half),
                Word::Month(m) => {
                    day.month = Some(m);
                    s.skip(b'-');
                }
                Word::Zone(hours) if read_number => zone.set(hours),
                _ => {
                    // Garbage words are illegal once a number has been read,
                    // and the first number must not follow one directly.
                    if read_number || matches!(s.peek(), Token::Number(..)) {
                        return BAD;
                    }
                }
            },
            Token::Symbol(b'+' | b'-') if zone.is_utc() || !time.parts.is_empty() => {
                zone.sign = token.sign();
                let (mut n, mut len) = (0, 0);
                if let Token::Number(v, l) = s.peek() {
                    s.next();
                    (n, len) = (v, l);
                }
                read_number = true;
                if s.peek() == Token::Symbol(b':') {
                    zone.hour = Some(n);
                    zone.minute = None;
                } else if len == 1 || len == 2 {
                    zone.hour = Some(n);
                    zone.minute = Some(0);
                } else if len == 3 || len == 4 {
                    zone.hour = Some(n / 100);
                    zone.minute = Some(n % 100);
                } else {
                    return BAD;
                }
            }
            Token::Symbol(b'+' | b'-' | b')') if read_number => return BAD,
            _ => {}
        }
        token = s.next();
    }
    let (Some((y, m, d)), Some(ms)) = (day.date(), time.milliseconds()) else {
        return BAD;
    };
    let days = crate::datetime::days_from_civil(y as f64, m as f64 + 1.0, d as f64);
    let stamp = days * 86_400_000.0 + ms as f64;
    let Some(sign) = zone.sign else {
        // Out of a date's range in every time zone.
        return if stamp.abs() > 8.64e15 + 86_400_000.0 {
            BAD
        } else {
            Parsed::Local
        };
    };
    let offset = zone.hour.unwrap_or(0) * 3600 + zone.minute.unwrap_or(0) * 60;
    let stamp = stamp - (sign * offset) as f64 * 1000.0;
    Parsed::Time(if stamp.abs() > 8.64e15 {
        f64::NAN
    } else {
        stamp
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn time(text: &str) -> Option<f64> {
        match parse_string(text, None) {
            Parsed::Time(t) if t.is_nan() => None,
            Parsed::Time(t) => Some(t),
            Parsed::Local => panic!("local: {text}"),
        }
    }

    /// Values of Node (`tools/timestamp-vectors.mjs` compares many more).
    #[test]
    fn dates_of_node() {
        for (text, expected) in [
            ("2020-01-01", 1_577_836_800_000.0),
            ("2020-01-01 09:30", 1_577_871_000_000.0),
            ("2020-01-01T09:30:00+08:00", 1_577_842_200_000.0),
            ("20 Feb 2020 00:00 +0300", 1_582_146_000_000.0),
            ("Feb 01 2020 22:10:05", 1_580_595_005_000.0),
            ("01 Jan 2020", 1_577_836_800_000.0),
            ("1/2/2020 GMT+8", 1_577_894_400_000.0),
        ] {
            assert_eq!(time(text), Some(expected), "{text}");
        }
        assert_eq!(time("2020-13-01"), None);
        assert_eq!(time("not a date"), None);
        assert_eq!(time("659953-10-09-03:30"), None);
    }
}
