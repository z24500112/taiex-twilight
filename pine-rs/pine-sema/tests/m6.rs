// SPDX-License-Identifier: AGPL-3.0-only

//! Libraries (M6, DESIGN.md §1.17): which are read and when, what of them
//! gets into the program, the texts of what is wrong. What the scripts give is
//! in `pine-host/tests/m6-cases.txt`.

use std::cell::RefCell;
use std::collections::HashMap;

use pine_sema::{compile_with, prepare, Library, Options};

/// Libraries by path, and the reads in their order.
#[derive(Default)]
struct Shelf {
    texts: HashMap<&'static str, Option<String>>,
    reads: RefCell<Vec<String>>,
}

impl Library for Shelf {
    fn source(&self, user: &str, name: &str, version: u64) -> Result<Option<String>, String> {
        let path = format!("{user}/{name}/{version}");
        self.reads.borrow_mut().push(path.clone());
        let text = self.texts.get(path.as_str());
        text.cloned().ok_or_else(|| "no such library".to_string())
    }
}

fn shelf(libraries: &[(&'static str, &str)]) -> Shelf {
    let text = |body: &str| Some(format!("//@version=6\nlibrary(\"L\")\n{body}\n"));
    Shelf {
        texts: libraries.iter().map(|(p, b)| (*p, text(b))).collect(),
        reads: RefCell::default(),
    }
}

fn source(body: &str) -> String {
    format!("//@version=6\nindicator(\"t\")\n{body}\n")
}

fn error(body: &str, shelf: &Shelf) -> String {
    match compile_with(&source(body), Options::default(), shelf) {
        Ok(_) => panic!("compiled: {body}"),
        Err(e) => e.to_string(),
    }
}

#[test]
fn each_library_is_read_once_level_by_level() {
    let shelf = shelf(&[
        ("U/A/1", "import U/C/1\nexport f() => C.f()"),
        ("U/B/2", "import U/C/1\nimport U/A/1\nexport f() => A.f()"),
        ("U/C/1", "export f() => 1"),
    ]);
    let body = "import U/A/1\nimport U/B/2 as b\nplot(A.f() + b.f())";
    compile_with(&source(body), Options::default(), &shelf).expect("a program");
    assert_eq!(*shelf.reads.borrow(), ["U/A/1", "U/B/2", "U/C/1"]);
}

/// Ahead of a syntax error of the script (T156).
#[test]
fn the_read_comes_before_the_script() {
    let shelf = shelf(&[]);
    assert_eq!(error("import U/A/1\nplot(", &shelf), "no such library");
}

#[test]
fn only_what_the_script_reaches_is_linked() {
    let shelf = shelf(&[(
        "U/A/1",
        "g = close * 2\nother = open\nh(float x) => x + g\nexport f(float x) => h(x)\nexport unused() => other",
    )]);
    let body = "import U/A/1 as a\ng = 3\nplot(a.f(close) + g)";
    let options = Options {
        short: false,
        ..Options::default()
    };
    let program = compile_with(&source(body), options, &shelf).expect("a program");
    let dump = program.dump();
    assert!(dump.contains("U$A$1$g"), "{dump}");
    assert!(
        dump.contains("U$A$1$f") && dump.contains("U$A$1$h"),
        "{dump}"
    );
    assert!(
        !dump.contains("other") && !dump.contains("unused"),
        "{dump}"
    );
}

#[test]
fn what_is_wrong_names_the_library() {
    let shelf = shelf(&[
        (
            "U/A/1",
            "import U/B/1 as b\nexport f() => b.g()\nhidden() => 1",
        ),
        ("U/B/1", "import U/A/1 as a\nexport g() => a.f()"),
        ("U/C/1", "export f() => (1"),
        ("U/D/1", "f() => 1\nexport g() => f()"),
        (
            "U/E/1",
            "export f(float x) => request.security(\"X\", \"D\", x)",
        ),
    ]);
    let failed = |body: &str| {
        let text = error(body, &shelf);
        let ahead = "Failed to transpile Pine Script version 6: ";
        text.strip_prefix(ahead).unwrap_or(&text).to_string()
    };
    for (body, message) in [
        (
            "import U/A/1 as a\nplot(a.f())",
            "Circular library import: U/A/1 -> U/B/1 -> U/A/1",
        ),
        (
            "import U/D/1 as a\nimport U/D/1 as a\nplot(a.g())",
            "Duplicate import alias \"a\"",
        ),
        (
            "import U/D/1 as a\nplot(a.f())",
            "Could not find function or function reference \"a.f\": library \"U/D/1\" does not export it",
        ),
        (
            "import U/E/1 as a\nplot(a.f(close))",
            "Library \"U/E/1\": request.security() 的 expression 不能依賴匯出函式參數 x",
        ),
    ] {
        assert_eq!(failed(body), message, "{body}");
    }
    let broken = failed("import U/C/1 as a\nplot(a.f())");
    let ahead = "Failed to parse library \"U/C/1\": ";
    assert!(broken.starts_with(ahead), "{broken}");
}

/// `null` for a library of a library is an error only where it is used.
#[test]
fn a_library_without_a_text_matters_where_it_is_used() {
    let mut shelf = shelf(&[(
        "U/A/1",
        "import U/B/1 as b\nexport f() => b.g()\nexport h() => 1",
    )]);
    shelf.texts.insert("U/B/1", None);
    let unused = source("import U/A/1 as a\nplot(a.h())");
    assert!(compile_with(&unused, Options::default(), &shelf).is_ok());
    let used = error("import U/A/1 as a\nplot(a.f())", &shelf);
    assert!(
        used.contains("uses b.g() from \"U/B/1\", which could not be resolved"),
        "{used}"
    );
    let own = error("import U/B/1 as b\nplot(close)", &shelf);
    assert!(
        own.contains("the import resolver returned no source"),
        "{own}"
    );
}

/// The settings are the script's alone (T232).
#[test]
fn the_settings_do_not_wait_for_the_library() {
    let shelf = shelf(&[("U/C/1", "export f() => (1")]);
    let script = "//@version=6\nindicator(\"t\", timeframe = \"W\")\nimport U/C/1 as a\nn = input.int(3)\nplot(a.f())\n";
    let decl = prepare(script, &shelf).expect("settings");
    assert_eq!(decl.inputs.len(), 1);
    assert!(decl.setting("timeframe").is_some());
}

/// Variables written from each other are followed once, not along every way
/// through them: of twelve there are more ways than a compiler has time for.
#[test]
fn a_request_beside_a_drawing_does_not_follow_every_way() {
    let names: Vec<String> = (0..12).map(|i| format!("x{i}")).collect();
    let mut knot = vec!["knot(float a) =>".to_string()];
    knot.extend(names.iter().map(|x| format!("    var float {x} = 1.0")));
    knot.extend(
        names
            .iter()
            .map(|x| format!("    {x} := {}", names.join(" + "))),
    );
    knot.push("    x0 + a".into());
    let asked = "request.security(syminfo.tickerid, \"D\", knot(close))";
    let script = source(&format!(
        "{}\nplot({asked})\nplot({asked})\nlabel.new(bar_index, 1, \"x\")",
        knot.join("\n")
    ));
    assert!(compile_with(&script, Options::default(), &shelf(&[])).is_ok());
}
