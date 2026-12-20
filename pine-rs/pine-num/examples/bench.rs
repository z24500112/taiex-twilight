// SPDX-License-Identifier: AGPL-3.0-only

//! Nanoseconds per call of the math functions:
//!
//! ```text
//! cargo run -p pine-num --release --example bench
//! ```
//!
//! The arguments are those whose JavaScript timings
//! `pine-rs/tools/intel-libm-vectors.mjs` prints: 4096 per function, from the
//! same splitmix64 sequence.

use std::hint::black_box;
use std::time::Instant;

/// A math function of one or two arguments.
type Function = fn(f64, f64) -> f64;

struct SplitMix(u64);

impl SplitMix {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn uniform(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (hi - lo) * ((self.next() >> 11) as f64 / 9_007_199_254_740_992.0)
    }
}

fn main() {
    const INPUTS: usize = 4096;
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
        ("pine_log", |x, _| pine_num::pine_log(x)),
    ];
    let mut random = SplitMix(0x0123_4567_89ab_cdef);
    for (name, function) in functions {
        let inputs: Vec<(f64, f64)> = (0..INPUTS)
            .map(|_| match name {
                "sin" | "cos" | "tan" | "atan" => (random.uniform(-10.0, 10.0), 0.0),
                "exp" => (random.uniform(-20.0, 20.0), 0.0),
                "log" | "log10" | "pine_log" => (random.uniform(1.0, 2000.0), 0.0),
                "pow" => {
                    let x = random.uniform(0.5, 2000.0);
                    (x, random.uniform(-3.0, 3.0))
                }
                _ => (random.uniform(-1.0, 1.0), 0.0),
            })
            .collect();
        let run = |rounds: usize| {
            let start = Instant::now();
            let mut sink = 0.0;
            for _ in 0..rounds {
                for &(x, y) in &inputs {
                    sink += function(black_box(x), black_box(y));
                }
            }
            black_box(sink);
            start.elapsed().as_secs_f64() * 1e9 / (rounds * INPUTS) as f64
        };
        run(20);
        let ns = (0..5).map(|_| run(200)).fold(f64::INFINITY, f64::min);
        println!("{name:9} {ns:7.1} ns/call");
    }
}
