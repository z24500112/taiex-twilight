// SPDX-License-Identifier: AGPL-3.0-only

//! What the host reads from a script before it runs (`prepare`): its
//! inputs, its declaration's settings, the title and the overlay written in
//! its text (`dte`, `fte`, `ple`, `hR` of the bundle; DESIGN.md §1.11.6).

use pine_vm::ir::{Declaration, InputMeta, Setting};
use pine_vm::value::{is_js_space, js_trim};

use crate::front::inputs::{text, Given, Settings, Site};
use crate::front::tree::Lit;
use crate::front::types::{color_rgb, hex_color, ConstType};

fn setting(given: &Given) -> Setting {
    match given {
        Given::Undefined => Setting::Undef,
        Given::One(l) => literal(l),
        Given::List(items) => Setting::List(
            items
                .iter()
                .map(|i| i.as_ref().map_or(Setting::Undef, literal))
                .collect(),
        ),
    }
}

fn literal(l: &Lit) -> Setting {
    match l {
        Lit::Null => Setting::Null,
        Lit::Bool(b) => Setting::Bool(*b),
        Lit::Num(n) => Setting::Num(*n),
        Lit::Str(s) => Setting::Str(s.to_string()),
    }
}

/// `inputs`, `props` and `meta` of a script: the inputs of one the front end
/// accepts (`sites`; none for one it refuses after its type checks), and the
/// declaration's settings, where the script alone passes the checks.
pub fn declaration(source: &str, sites: &[Site], settings: Option<&Settings>) -> Declaration {
    let mut decl = Declaration {
        written_title: written_title(source),
        written_overlay: written_overlay(source),
        visible_range: visible_range(source),
        ..Declaration::default()
    };
    if let Some(s) = settings {
        decl.strategy = s.strategy;
        let settings = s.list.iter().map(|(k, v)| (k.clone(), setting(v)));
        decl.settings = settings.collect();
    }
    decl.inputs = sites
        .iter()
        .enumerate()
        .filter_map(|(i, s)| input(s, i))
        .enumerate()
        .map(|(i, (mut meta, title))| {
            if meta.key.is_empty() {
                meta.key = title.clone().unwrap_or_else(|| format!("input{i}"));
            }
            if meta.title.is_empty() && title.is_none() {
                meta.title = format!("Input {}", i + 1);
            }
            meta
        })
        .collect();
    let mut add =
        |name: &str, title: &str, kind: &'static str, defval: Setting, min: Option<f64>| {
            let mut key = format!("@pine/{name}");
            while decl.inputs.iter().any(|i| i.key == key) {
                key.insert(0, '@');
            }
            decl.inputs.push(InputMeta {
                key,
                title: title.into(),
                kind,
                defval,
                names: Vec::new(),
                active: None,
                display: None,
                min,
                max: None,
                step: None,
                options: None,
                group: Some("計算".into()),
                inline: None,
                tooltip: None,
            });
        };
    let given = |name: &str| {
        decl.settings
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v)
    };
    let count = given("calc_bars_count").cloned();
    let frame = given("timeframe").cloned();
    let gaps = given("timeframe_gaps").cloned();
    if let Some(count) = count {
        add("calc_bars_count", "計算根數", "int", count, Some(0.0));
    }
    if let Some(frame) = frame {
        add("timeframe", "週期", "timeframe", frame, None);
        if let Some(gaps) = gaps {
            add("timeframe_gaps", "等待週期收棒", "bool", gaps, None);
        }
    }
    decl
}

/// `fte` and `ple` of one site; its key and title are completed with its
/// rank by the caller. `None`: a bare `input()` whose type cannot be told.
fn input(site: &Site, index: usize) -> Option<(InputMeta, Option<String>)> {
    let given = |name: &str| site.arg(name).unwrap_or(&Given::Undefined);
    let default = given("defval");
    let mut kind = match site.function.as_str() {
        "" => bare_type(default, site.default_type)?,
        "bool" => "bool",
        "color" => "color",
        "float" => "float",
        "int" => "int",
        "price" => "price",
        "session" => "session",
        "source" => "source",
        "symbol" => "symbol",
        "text_area" => "text_area",
        "time" => "time",
        "timeframe" => "timeframe",
        // `enum`: a list of titles.
        _ => "string",
    };
    let mut value = default.clone();
    if kind == "color" {
        // `nV`: a colour's name as `#RRGGBBAA`.
        if let Given::One(Lit::Str(s)) = &value {
            if let Some(hex) = hex_color(s) {
                value = Given::One(Lit::Str(hex.into()));
            }
        }
    }
    let display = match site.arg("display") {
        Some(Given::One(Lit::Str(d))) => match d.strip_prefix("display.").unwrap_or(d) {
            "none" => "none",
            "data_window" => "data_window",
            "status_line" => "status_line",
            _ => "all",
        },
        Some(_) => "all",
        None if matches!(kind, "bool" | "color" | "time" | "text_area") => "none",
        None => "all",
    };
    // `ule`: a string that names a colour constant.
    if kind == "string" {
        if let Given::One(Lit::Str(s)) = &value {
            let named = js_trim(s).to_ascii_lowercase();
            if named.strip_prefix("color.").and_then(color_rgb).is_some() {
                kind = "color";
            }
        }
    }
    let string = |name: &str| match site.arg(name) {
        None | Some(Given::Undefined) => None,
        Some(v) => Some(text(v)),
    };
    let number = |name: &str| match given(name) {
        Given::One(Lit::Num(n)) => Some(*n),
        _ => None,
    };
    let options = match given("options") {
        Given::List(items) => Some(
            items
                .iter()
                .map(|i| text(&i.clone().map_or(Given::Undefined, Given::One)))
                .collect(),
        ),
        _ if kind == "source" => Some(
            [
                "open", "high", "low", "close", "hl2", "hlc3", "hlcc4", "ohlc4",
            ]
            .map(String::from)
            .to_vec(),
        ),
        _ => None,
    };
    let title = string("title");
    let variable = site.variable.clone();
    Some((
        InputMeta {
            key: variable.clone().or(title.clone()).unwrap_or_default(),
            title: title.clone().or(variable).unwrap_or_default(),
            kind,
            defval: shown_default(&value, kind),
            names: [
                Some(format!("in_{index}")),
                site.variable.clone(),
                title.clone(),
            ]
            .into_iter()
            .flatten()
            .filter(|name| !name.is_empty())
            .collect(),
            active: site.active.map(|a| (format!("in_{index}"), a)),
            display: Some(display),
            min: number("minval"),
            max: number("maxval"),
            step: number("step"),
            options,
            group: string("group"),
            inline: string("inline"),
            tooltip: string("tooltip").filter(|t| !t.is_empty()),
        },
        title,
    ))
}

/// `mte`: the type of a bare `input()`.
fn bare_type(default: &Given, folded: Option<ConstType>) -> Option<&'static str> {
    match folded {
        Some(ConstType::Int) => return Some("int"),
        Some(ConstType::Float) => return Some("float"),
        Some(ConstType::Bool) => return Some("bool"),
        Some(ConstType::Str) => return Some("string"),
        Some(ConstType::Color) => return Some("color"),
        Some(ConstType::Source) => return Some("source"),
        _ => {}
    }
    match default {
        Given::One(Lit::Bool(_)) => Some("bool"),
        Given::One(Lit::Num(n)) if n.fract() == 0.0 => Some("int"),
        Given::One(Lit::Num(_)) => Some("float"),
        Given::One(Lit::Str(s)) if crate::front::types::is_source(s) => Some("source"),
        Given::One(Lit::Str(s)) if s.starts_with('#') => Some("color"),
        Given::One(Lit::Str(_)) => Some("string"),
        _ => None,
    }
}

/// `hle`: the default as the dialog holds it.
fn shown_default(value: &Given, kind: &str) -> Setting {
    match kind {
        "bool" => Setting::Bool(match value {
            Given::One(Lit::Bool(b)) => *b,
            Given::One(Lit::Num(n)) => *n != 0.0 && !n.is_nan(),
            Given::One(Lit::Str(s)) => !s.is_empty(),
            Given::List(_) => true,
            _ => false,
        }),
        "int" | "float" | "price" | "time" => Setting::Num(match value {
            Given::One(Lit::Num(n)) => *n,
            Given::One(Lit::Bool(b)) => f64::from(u8::from(*b)),
            Given::One(Lit::Str(s)) => {
                let n = pine_vm::value::string_to_number(s);
                if n.is_nan() {
                    0.0
                } else {
                    n
                }
            }
            _ => 0.0,
        }),
        _ => {
            let text = match value {
                Given::Undefined | Given::One(Lit::Null) => String::new(),
                other => text(other),
            };
            if kind == "color" {
                // `lle`: the dialog's own palette.
                let name = js_trim(&text).to_ascii_lowercase();
                let name = name.strip_prefix("color.").unwrap_or(&name);
                if let Some(hex) = dialog_color(name) {
                    return Setting::Str(hex.into());
                }
            }
            Setting::Str(text)
        }
    }
}

/// `oR`.
fn dialog_color(name: &str) -> Option<&'static str> {
    Some(match name {
        "aqua" => "#00BCD4",
        "black" => "#363A45",
        "blue" => "#2196F3",
        "fuchsia" => "#E040FB",
        "gray" => "#787B86",
        "green" => "#4CAF50",
        "lime" => "#00E676",
        "maroon" => "#880E4F",
        "navy" => "#311B92",
        "olive" => "#808000",
        "orange" => "#FF9800",
        "purple" => "#9C27B0",
        "red" => "#F23645",
        "silver" => "#B2B5BE",
        "teal" => "#089981",
        "white" => "#FFFFFF",
        "yellow" => "#FDD835",
        _ => return None,
    })
}

fn skip_space(text: &str) -> &str {
    text.trim_start_matches(is_js_space)
}

/// `/^\s*(?:indicator|strategy)\s*\(\s*(?:title\s*=\s*)?(["'])((?:\\.|(?!\1).)*)\1/m`,
/// the escapes undone and the text trimmed.
fn written_title(source: &str) -> Option<String> {
    let starts = std::iter::once(0).chain(
        source
            .char_indices()
            .filter(|(_, c)| is_line_end(*c))
            .map(|(i, c)| i + c.len_utf8()),
    );
    for start in starts {
        let rest = skip_space(&source[start..]);
        let Some(rest) = rest
            .strip_prefix("indicator")
            .or_else(|| rest.strip_prefix("strategy"))
        else {
            continue;
        };
        let Some(rest) = skip_space(rest).strip_prefix('(') else {
            continue;
        };
        let rest = skip_space(rest);
        let named = rest
            .strip_prefix("title")
            .and_then(|r| skip_space(r).strip_prefix('='))
            .map(skip_space);
        let found = named.and_then(quoted).or_else(|| quoted(rest));
        if let Some(text) = found {
            return Some(js_trim(&unescaped(text)).to_string());
        }
    }
    None
}

fn is_line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// The text of a string on one line: up to the first quote no backslash
/// escapes, else (no such quote) up to the last escaped one.
fn quoted(text: &str) -> Option<&str> {
    let quote = text.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    let body = &text[1..];
    let mut escaped_quote = None;
    let mut chars = body.char_indices();
    while let Some((i, c)) = chars.next() {
        if is_line_end(c) {
            break;
        }
        if c == quote {
            return Some(&body[..i]);
        }
        if c == '\\' {
            match body[i + 1..].chars().next() {
                Some(next) if !is_line_end(next) => {
                    if next == quote {
                        escaped_quote = Some(i + 1);
                    }
                    chars.next();
                }
                _ => {}
            }
        }
    }
    escaped_quote.map(|i| &body[..i])
}

/// `replace(/\\(.)/g, "$1")`.
fn unescaped(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match chars.peek() {
            Some(next) if c == '\\' && !is_line_end(*next) => {
                out.push(*next);
                chars.next();
            }
            _ => out.push(c),
        }
    }
    out
}

/// `/(?<![\w.$])overlay\s*[:=]\s*true/`.
fn written_overlay(source: &str) -> bool {
    source.match_indices("overlay").any(|(i, word)| {
        let free = !source[..i]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '$'));
        let rest = skip_space(&source[i + word.len()..]);
        free && rest
            .strip_prefix([':', '='])
            .is_some_and(|r| skip_space(r).starts_with("true"))
    })
}

/// `/chart\.(left|right)_visible_bar(_time)?\b/`.
fn visible_range(source: &str) -> bool {
    ["chart.left_visible_bar", "chart.right_visible_bar"]
        .iter()
        .any(|name| {
            source.match_indices(name).any(|(i, _)| {
                let rest = &source[i + name.len()..];
                let ends = |r: &str| {
                    !r.chars()
                        .next()
                        .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
                };
                ends(rest) || rest.strip_prefix("_time").is_some_and(ends)
            })
        })
}
