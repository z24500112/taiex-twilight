// SPDX-License-Identifier: AGPL-3.0-only

//! Reads doubles as 16 hex digits of their bits, one a line, and prints
//! `pine_num::js::number_to_string` of each: compared with JavaScript's
//! `String(x)` by `pine-rs/tools/tostring-vectors.mjs`.

use std::io::{BufRead, Write};

fn main() {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = std::io::BufWriter::new(stdout.lock());
    for line in stdin.lock().lines() {
        let line = line.expect("line");
        let bits = u64::from_str_radix(line.trim(), 16).expect("hex bits");
        writeln!(
            out,
            "{}",
            pine_num::js::number_to_string(f64::from_bits(bits))
        )
        .expect("write");
    }
}
