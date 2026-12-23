// SPDX-License-Identifier: AGPL-3.0-only

//! Compares with the JavaScript engine on the arguments recorded by
//! `pine-rs/tools/intel-libm-vectors.mjs` (millions of arguments that reach
//! the rarely taken paths too; too large to commit):
//!
//! ```text
//! node --experimental-strip-types pine-rs/tools/intel-libm-vectors.mjs vectors.bin
//! PINE_NUM_JS_VECTORS=vectors.bin cargo test -p pine-num --release -- --ignored
//! ```

/// A math function of one or two arguments.
type Function = fn(f64, f64) -> f64;

#[test]
#[ignore = "needs PINE_NUM_JS_VECTORS from pine-rs/tools/intel-libm-vectors.mjs"]
fn matches_the_javascript_engine() {
    let path = std::env::var("PINE_NUM_JS_VECTORS").expect("PINE_NUM_JS_VECTORS");
    let data = std::fs::read(&path).expect("vectors");
    let functions: [(&str, Function); 11] = [
        ("sin", |x, _| pine_num::sin(x)),
        ("cos", |x, _| pine_num::cos(x)),
        ("tan", |x, _| pine_num::tan(x)),
        ("exp", |x, _| pine_num::exp(x)),
        ("log", |x, _| pine_num::log(x)),
        ("log10", |x, _| pine_num::log10(x)),
        ("pow", pine_num::pow),
        ("asin", |x, _| pine_num::asin(x)),
        ("acos", |x, _| pine_num::acos(x)),
        ("atan", |x, _| pine_num::atan(x)),
        ("pineLog", |x, _| pine_num::pine_log(x)),
    ];
    let mut reader = Reader { data: &data, at: 0 };
    let mut failed = 0;
    for (name, function) in functions {
        let count = u32::from_le_bytes(reader.take()) as usize;
        let mut mismatches = Vec::new();
        for _ in 0..count {
            let x = reader.f64();
            let y = if name == "pow" { reader.f64() } else { 0.0 };
            let want = reader.f64();
            let got = function(x, y);
            if !(got.to_bits() == want.to_bits() || (got.is_nan() && want.is_nan())) {
                mismatches.push(format!(
                    "{name} {:016x} {:016x}: want {:016x} got {:016x}",
                    x.to_bits(),
                    y.to_bits(),
                    want.to_bits(),
                    got.to_bits()
                ));
            }
        }
        eprintln!("{name:7} {}/{count}", count - mismatches.len());
        for mismatch in mismatches.iter().take(5) {
            eprintln!("    {mismatch}");
        }
        failed += mismatches.len();
    }
    assert_eq!(reader.at, data.len());
    assert_eq!(failed, 0);
}

struct Reader<'a> {
    data: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> [u8; N] {
        let bytes = self.data[self.at..self.at + N]
            .try_into()
            .expect("truncated vectors");
        self.at += N;
        bytes
    }

    fn f64(&mut self) -> f64 {
        f64::from_bits(u64::from_le_bytes(self.take()))
    }
}
