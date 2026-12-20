// SPDX-License-Identifier: AGPL-3.0-only
//
// Parses .pine files with pine-syntax and prints one JSON line per file in
// the format of pine-rs/tools/parse-oracle.mjs (the JavaScript engine's
// parser), so pine-rs/tools/parse-compare.mjs can compare the two:
//   {"file", "ok": true, "ast": <tree in PineTS's shape>}
//   {"file", "ok": false, "error": {"message", "line", "column", "text"}}
//
//   cargo run --release -p pine-syntax --example parse-corpus -- [--time] [--bench N] (--list FILE | FILE...)
//
// --time   print the total parse time to stderr
// --bench  parse every file N times without output and print the time

mod pinets_shape;

use std::io::{BufWriter, Write};
use std::time::{Duration, Instant};

fn read(file: &str) -> String {
    let bytes = std::fs::read(file).unwrap_or_else(|e| panic!("{file}: {e}"));
    // Node reads the files as UTF-8 with replacement characters.
    String::from_utf8_lossy(&bytes).into_owned()
}

fn main() {
    // The tree walks below recurse as deep as the tree.
    std::thread::Builder::new()
        .stack_size(256 << 20)
        .spawn(run)
        .expect("thread")
        .join()
        .expect("parse-corpus");
}

fn run() {
    let mut files: Vec<String> = Vec::new();
    let mut time = false;
    let mut bench: Option<usize> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--time" => time = true,
            "--bench" => bench = Some(args.next().expect("--bench N").parse().expect("count")),
            "--list" => {
                let list =
                    std::fs::read_to_string(args.next().expect("--list FILE")).expect("list");
                files.extend(list.lines().filter(|l| !l.is_empty()).map(str::to_string));
            }
            _ => files.push(arg),
        }
    }

    if let Some(rounds) = bench {
        let sources: Vec<String> = files.iter().map(|f| read(f)).collect();
        let started = Instant::now();
        for _ in 0..rounds {
            for source in &sources {
                let _ = pine_syntax::lexer::tokenize(source);
            }
        }
        let lexing = started.elapsed();
        eprintln!(
            "rust: lexing alone {:.3} s per round",
            lexing.as_secs_f64() / rounds as f64
        );
        let started = Instant::now();
        let mut ok = 0;
        for _ in 0..rounds {
            for source in &sources {
                if pine_syntax::parse(source).is_ok() {
                    ok += 1;
                }
            }
        }
        let elapsed = started.elapsed();
        eprintln!(
            "rust: {} files x {rounds}, {ok} parsed, {:.3} s total, {:.3} s per round",
            sources.len(),
            elapsed.as_secs_f64(),
            elapsed.as_secs_f64() / rounds as f64
        );
        return;
    }

    let stdout = std::io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let mut parse_time = Duration::ZERO;
    for file in &files {
        let source = read(file);
        let started = Instant::now();
        let result = pine_syntax::parse(&source);
        parse_time += started.elapsed();
        let line = match result {
            Ok(program) => {
                let ast = pinets_shape::Shaper::default().program(&program);
                serde_json::json!({"file": file, "ok": true, "ast": ast})
            }
            Err(e) => {
                serde_json::json!({"file": file, "ok": false, "error": pinets_shape::error(&e)})
            }
        };
        serde_json::to_writer(&mut out, &line).expect("write");
        out.write_all(b"\n").expect("write");
    }
    out.flush().expect("flush");
    if time {
        eprintln!(
            "rust: {} files, lex+parse {:.3} s",
            files.len(),
            parse_time.as_secs_f64()
        );
    }
}
