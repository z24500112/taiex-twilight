// SPDX-License-Identifier: AGPL-3.0-only

//! testdata/pine-java-math-oracle.json.gz holds java.lang.Math and StrictMath
//! results for random, wide-range and special arguments (OpenJDK 17 on an
//! Intel processor). TradingView computes Pine math functions with
//! java.lang.Math, so every line must give the same bits. Each line is
//! `<fn> <argument bits> [<second argument bits>] = <result bits>`; asin, acos
//! and atan are StrictMath, Masin, Macos and Matan are Math.

use std::collections::BTreeMap;
use std::io::Read;

fn oracle() -> Vec<String> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../testdata/pine-java-math-oracle.json.gz"
    );
    let file = std::fs::File::open(path).expect("testdata/pine-java-math-oracle.json.gz");
    let mut json = String::new();
    flate2::read::GzDecoder::new(file)
        .read_to_string(&mut json)
        .expect("gzip");
    let value: serde_json::Value = serde_json::from_str(&json).expect("json");
    value["lines"]
        .as_array()
        .expect("lines")
        .iter()
        .map(|line| line.as_str().expect("line").to_owned())
        .collect()
}

fn bits(hex: &str) -> f64 {
    f64::from_bits(u64::from_str_radix(hex, 16).expect("hex bits"))
}

fn function(name: &str) -> fn(f64, f64) -> f64 {
    match name {
        "sin" => |x, _| pine_num::sin(x),
        "cos" => |x, _| pine_num::cos(x),
        "tan" => |x, _| pine_num::tan(x),
        "exp" => |x, _| pine_num::exp(x),
        "log" => |x, _| pine_num::log(x),
        "log10" => |x, _| pine_num::log10(x),
        "pow" => pine_num::pow,
        "asin" | "Masin" => |x, _| pine_num::asin(x),
        "acos" | "Macos" => |x, _| pine_num::acos(x),
        "atan" | "Matan" => |x, _| pine_num::atan(x),
        _ => panic!("unknown oracle function {name}"),
    }
}

#[test]
fn every_oracle_line_has_the_bits_of_java() {
    let lines = oracle();
    // name -> (checked, mismatches)
    let mut results: BTreeMap<String, (usize, Vec<String>)> = BTreeMap::new();
    for line in &lines {
        let (call, result) = line.split_once(" = ").expect("' = '");
        let mut parts = call.split(' ');
        let name = parts.next().expect("name");
        let x = bits(parts.next().expect("argument"));
        let y = parts.next().map_or(0.0, bits);
        let got = function(name)(x, y);
        let want = bits(result);
        let entry = results.entry(name.to_owned()).or_default();
        entry.0 += 1;
        // Java's NaN results compare as NaN, whatever their payload.
        if !(got.to_bits() == want.to_bits() || (got.is_nan() && want.is_nan())) {
            entry.1.push(format!("{line} (got {:016x})", got.to_bits()));
        }
    }
    let mut total = 0;
    let mut failed = 0;
    for (name, (checked, mismatches)) in &results {
        eprintln!("{name:6} {}/{checked}", checked - mismatches.len());
        for mismatch in mismatches.iter().take(5) {
            eprintln!("    {mismatch}");
        }
        total += checked;
        failed += mismatches.len();
    }
    eprintln!("total  {}/{total}", total - failed);
    assert_eq!(total, 77_513);
    assert_eq!(failed, 0);
}
