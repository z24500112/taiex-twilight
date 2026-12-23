// SPDX-License-Identifier: AGPL-3.0-only

//! `parsePineTimestampString` of every line of standard input, for
//! `tools/timestamp-vectors.mjs`: the milliseconds, `NaN`, or `local` for a
//! date without a zone (the machine's time zone decides).

use std::io::{BufRead, Write};

use pine_std::timestamp::{parse_string, Parsed};

fn main() {
    let stdin = std::io::stdin();
    let mut out = std::io::BufWriter::new(std::io::stdout().lock());
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        // A JSON string: control characters and non-ASCII text survive.
        let text: String = serde_unescape(&line);
        let _ = match parse_string(&text, None) {
            Parsed::Time(t) if t.is_nan() => writeln!(out, "NaN"),
            Parsed::Time(t) => writeln!(out, "{t}"),
            Parsed::Local => writeln!(out, "local"),
        };
    }
}

/// `\uXXXX` escapes only.
fn serde_unescape(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(i) = rest.find("\\u") {
        out.push_str(&rest[..i]);
        let code = u32::from_str_radix(&rest[i + 2..i + 6], 16).unwrap_or(0xFFFD);
        out.push(char::from_u32(code).unwrap_or('\u{FFFD}'));
        rest = &rest[i + 6..];
    }
    out.push_str(rest);
    out
}
