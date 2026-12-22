// SPDX-License-Identifier: AGPL-3.0-only

//! `display.*` and its `+`/`-` (`web/src/pine-display.ts`): the bundle holds
//! symbols, one per set of places; here the text `g_` gives the plots, one
//! per set too.

use pine_vm::ir::CallSite;
use pine_vm::{RunError, State, Value};

const PLACES: [&str; 5] = [
    "pane",
    "price_scale",
    "status_line",
    "data_window",
    "pine_screener",
];
const ALL: u32 = (1 << (PLACES.len() + 1)) - 1;

fn mask(text: &str) -> Option<u32> {
    if text == "all" {
        return Some(ALL);
    }
    if text == "none" {
        return Some(0);
    }
    let (mut rest, mut mask) = (text, 0);
    if let Some(r) = rest.strip_suffix('~') {
        (rest, mask) = (r, 1 << PLACES.len());
    }
    for (i, place) in PLACES.iter().enumerate() {
        if let Some(r) = rest.strip_prefix(place) {
            rest = r;
            mask |= 1 << i;
        }
    }
    rest.is_empty().then_some(mask)
}

fn text(mask: u32) -> String {
    if mask == 0 {
        return "none".into();
    }
    if mask == ALL {
        return "all".into();
    }
    let mut out: String = PLACES
        .iter()
        .enumerate()
        .filter(|(i, _)| mask & (1 << i) != 0)
        .map(|(_, p)| *p)
        .collect();
    if mask & (1 << PLACES.len()) != 0 {
        out.push('~');
    }
    out
}

/// `left + right` (or `-`) of two texts.
pub fn combine(left: &str, right: &str, add: bool) -> Option<String> {
    let (a, b) = (mask(left)?, mask(right)?);
    Some(text(if add { a | b } else { a & !b }))
}

fn operate(args: &[Value], add: bool) -> Result<Value, RunError> {
    let combined = match args {
        [Value::Str(a), Value::Str(b)] => combine(a.as_str(), b.as_str(), add),
        _ => None,
    };
    combined
        .map(|t| Value::str(&t))
        // A symbol beside anything else (an argument of an untyped
        // parameter).
        .ok_or_else(|| RunError::new("Cannot convert a Symbol value to a number"))
}

/// `display.__union(a, b)`.
pub fn union(_: &mut State, _: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    operate(args, true)
}

/// `display.__minus(a, b)`.
pub fn minus(_: &mut State, _: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    operate(args, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sets_of_places() {
        assert_eq!(
            combine("all", "status_line", false).as_deref(),
            Some("paneprice_scaledata_windowpine_screener~")
        );
        assert_eq!(
            combine("data_window", "pane", true).as_deref(),
            Some("panedata_window")
        );
        assert_eq!(combine("pane", "pane", false).as_deref(), Some("none"));
        let most = combine("all", "pane", false).unwrap();
        assert_eq!(combine(&most, "pane", true).as_deref(), Some("all"));
        assert_eq!(combine("lines", "pane", true), None);
    }
}
