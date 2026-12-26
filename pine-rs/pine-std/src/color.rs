// SPDX-License-Identifier: AGPL-3.0-only

//! `color.*` as the bundle runs them in v6 (PineTS's colour namespace, `Q_`
//! in `web/dist/pine-runtime.js`, with `web/src/pine-colors.ts` and the
//! patches of `web/pine-worker-build.ts:771-805`; DESIGN.md §1.8.5, §4 T46).
//! Colours are strings `#RRGGBBAA` (upper case); na is NaN.

use pine_num::js::{math_round, to_int32};
use pine_vm::ir::CallSite;
use pine_vm::value::is_js_space;
use pine_vm::{RunError, State, Value};

type Result = std::result::Result<Value, RunError>;

/// The colour of a gradient with no opacity.
const TRANSPARENT: &str = "#00000000";

fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Undef)
}

/// `ko(x)`: `null`, `undefined` or NaN.
fn missing(v: &Value) -> bool {
    v.is_missing()
}

/// `pineV6ColorAlpha(t)`: the alpha byte of a transparency (na → 100,
/// clamped to 0..100, not truncated).
pub fn v6_alpha(t: f64) -> f64 {
    let bounded = if t.is_nan() {
        100.0
    } else {
        t.clamp(0.0, 100.0)
    };
    math_round((1.0 - bounded / 100.0) * 255.0)
}

/// `color.new(color, transp)` (`Q_.new`).
pub fn new(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(tint(arg(args, 0), &arg(args, 1)))
}

pub fn tint(shade: Value, transp: &Value) -> Value {
    if matches!(transp, Value::Undef) {
        return shade;
    }
    let r = if missing(transp) {
        100.0
    } else {
        // `b6(r, 0, 100)`: Math.min(100, Math.max(0, r)).
        let r = transp.to_number();
        if r.is_nan() {
            f64::NAN
        } else {
            r.clamp(0.0, 100.0)
        }
    };
    let shade = if missing(&shade) {
        Value::str("#000000")
    } else {
        shade
    };
    let Value::Str(s) = &shade else {
        return shade;
    };
    let alpha = format!("{:02X}", v6_alpha(r) as u32);
    let text = s.as_str();
    if let Some(hex) = text.strip_prefix('#') {
        let rgb = if hex.chars().count() == 8 {
            hex.chars().take(6).collect::<String>()
        } else {
            hex.to_string()
        };
        return Value::str(&format!("#{rgb}{alpha}"));
    }
    if let Some(hex) = named(text) {
        return Value::str(&format!("#{}{alpha}", &hex[1..]));
    }
    if let Some([r, g, b, _]) = css(text, true) {
        let [r, g, b] = [r, g, b].map(|c| format!("{:02x}", c as u64));
        return Value::str(&format!("#{r}{g}{b}{alpha}"));
    }
    Value::str(&format!(
        "rgba({text}, {})",
        pine_vm::value::number_to_string((100.0 - r) / 100.0)
    ))
}

/// `color._stockTint(shade, transp, site)` with a folded site
/// (`pine-booleans.ts` constant tints, §4 T46): the transparency truncated,
/// a na shade na.
pub fn tint_folded(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let shade = arg(args, 0);
    if missing(&shade) {
        return Ok(Value::NA);
    }
    let transp = arg(args, 1);
    let t = match transp {
        Value::Undef => Value::Num(f64::NAN),
        v => Value::Num(v.to_number().trunc()),
    };
    Ok(tint(shade, &t))
}

/// The colour constants by name (`Qt`).
fn named(name: &str) -> Option<&'static str> {
    Some(match name {
        "aqua" => "#00BCD4",
        "black" => "#363A45",
        "blue" => "#2962FF",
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

/// The first `rgb(r, g, b)` or `rgba(r, g, b, a)` in a text, as the colour picker of
/// the settings dialog writes a colour. `spaced`: with spaces ahead of the commas too
/// (`color.new()`).
fn css(text: &str, spaced: bool) -> Option<[f64; 4]> {
    let read = |text: &str| -> Option<[f64; 4]> {
        let text = text.strip_prefix("rgb")?;
        let mut text = text.strip_prefix('a').unwrap_or(text).strip_prefix('(')?;
        let space = |text: &'_ str| text.len() - text.trim_start_matches(is_js_space).len();
        let mut parts = [0.0, 0.0, 0.0, 1.0];
        for i in 0..4 {
            text = &text[space(text)..];
            let own = |b: u8| b.is_ascii_digit() || i == 3 && b == b'.';
            let length = text.bytes().take_while(|b| own(*b)).count();
            if length == 0 {
                return None;
            }
            // `parseFloat`: up to a second point.
            let number = &text[..length];
            let second = number
                .match_indices('.')
                .nth(1)
                .map_or(length, |(at, _)| at);
            parts[i] = number[..second].parse().ok()?;
            text = &text[length..];
            let after = &text[space(text)..];
            if i >= 2 && after.starts_with(')') {
                return Some(parts);
            }
            text = if spaced { after } else { text }.strip_prefix(',')?;
        }
        None
    };
    text.match_indices("rgb")
        .find_map(|(at, _)| read(&text[at..]))
}

/// `parseInt(hex, 16)` of two hexadecimal digits.
fn hex_byte(s: &str) -> f64 {
    u8::from_str_radix(s, 16).map_or(f64::NAN, f64::from)
}

/// `ih(color)` then `Mu`: `[r, g, b, alpha]` with alpha in `0..1` rounded to
/// a byte; na is `[0, 0, 0, 0]`; anything unreadable `None`.
fn components(v: &Value) -> Option<[f64; 4]> {
    if missing(v) {
        return Some([0.0; 4]);
    }
    let Value::Str(s) = v else {
        return None;
    };
    let text = s.as_str().trim();
    let text = text.strip_prefix("color.").unwrap_or(text);
    let text = named(text).unwrap_or(text);
    let Some(hex) = text.strip_prefix('#') else {
        let [r, g, b, a] = css(text, false)?;
        return Some([r, g, b, math_round(a * 255.0) / 255.0]);
    };
    if !hex.is_ascii() {
        return None;
    }
    let [r, g, b, a] = match hex.len() {
        6 => [
            hex_byte(&hex[0..2]),
            hex_byte(&hex[2..4]),
            hex_byte(&hex[4..6]),
            1.0,
        ],
        8 => [
            hex_byte(&hex[0..2]),
            hex_byte(&hex[2..4]),
            hex_byte(&hex[4..6]),
            hex_byte(&hex[6..8]) / 255.0,
        ],
        _ => return None,
    };
    Some([r, g, b, math_round(a * 255.0) / 255.0])
}

/// `colorBytes(red, green, blue, alpha)` (`web/src/pine-colors.ts`): the
/// components packed with JavaScript's ToInt32 `|`/`<<`, so an
/// out-of-range component spills into the next byte.
fn color_bytes(red: f64, green: f64, blue: f64, alpha: f64) -> String {
    let packed = (to_int32(red)
        | to_int32(green).wrapping_shl(8)
        | to_int32(blue).wrapping_shl(16)
        | to_int32(alpha).wrapping_shl(24)) as u32;
    let rgba = ((packed & 0xff) << 24)
        | ((packed & 0xff00) << 8)
        | ((packed >> 8) & 0xff00)
        | (packed >> 24);
    format!("#{rgba:08X}")
}

/// `color.rgb(red, green, blue, transp = 0)` (`pineRgb`, v6).
pub fn rgb(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let t = match arg(args, 3) {
        Value::Undef => 0.0,
        v if missing(&v) => f64::NAN,
        v => v.to_number(),
    };
    let c = |i: usize| arg(args, i).to_number();
    Ok(Value::str(&color_bytes(c(0), c(1), c(2), v6_alpha(t))))
}

/// `color.from_gradient(value, bottom_value, top_value, bottom_color,
/// top_color)` (`pineV6Gradient`): premultiplied, truncated channels.
pub fn from_gradient(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let (e, r, n) = (arg(args, 0), arg(args, 1), arg(args, 2));
    if missing(&e) || missing(&r) || missing(&n) || n.strict_eq(&r) {
        return Ok(Value::str(TRANSPARENT));
    }
    if pine_vm::value::js_less_than(&n, &r) == Some(true) {
        let bottom = arg(args, 3);
        return Ok(if missing(&bottom) {
            Value::str(TRANSPARENT)
        } else {
            bottom
        });
    }
    let from = components(&arg(args, 3)).unwrap_or([0.0; 4]);
    let to = components(&arg(args, 4)).unwrap_or([0.0; 4]);
    let (e, r, n) = (e.to_number(), r.to_number(), n.to_number());
    // `b6(x, 0, 1)`: Math.min(1, Math.max(0, x)), NaN staying NaN.
    let x = (e - r) / (n - r);
    let fraction = if x.is_nan() { x } else { x.clamp(0.0, 1.0) };
    Ok(Value::str(&gradient(fraction, &from, &to)))
}

fn gradient(fraction: f64, from: &[f64; 4], to: &[f64; 4]) -> String {
    let left = 1.0 - fraction;
    let from_alpha = math_round(from[3] * 255.0);
    let to_alpha = math_round(to[3] * 255.0);
    let alpha = from_alpha * left + to_alpha * fraction;
    if alpha == 0.0 {
        return TRANSPARENT.to_string();
    }
    if fraction == 0.0 {
        return color_bytes(from[0], from[1], from[2], from_alpha);
    }
    if fraction == 1.0 {
        return color_bytes(to[0], to[1], to[2], to_alpha);
    }
    let opacity = alpha / 255.0;
    let channel = |i: usize| {
        ((from[i] * from_alpha / 255.0 * left + to[i] * to_alpha / 255.0 * fraction) / opacity)
            .trunc()
    };
    color_bytes(channel(0), channel(1), channel(2), alpha.trunc())
}

/// `color(x)` (`Q_.any`): NaN is `null`.
pub fn any(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(match arg(args, 0) {
        Value::Num(n) if n.is_nan() => Value::Null,
        v => v,
    })
}

/// `color.r`, `g`, `b`: the component, NaN for an unreadable colour (`0`
/// for na).
fn component(args: &[Value], i: usize) -> Value {
    Value::Num(components(&arg(args, 0)).map_or(f64::NAN, |c| c[i]))
}

pub fn r(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(component(args, 0))
}

pub fn g(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(component(args, 1))
}

pub fn b(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(component(args, 2))
}

/// `color.t`: `Math.round((1 - alpha) * 100)`; na is 100.
pub fn t(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Num(
        components(&arg(args, 0)).map_or(f64::NAN, |c| math_round((1.0 - c[3]) * 100.0)),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_of_the_picker() {
        let own = Value::str("rgba(23, 150, 240, 0.55)");
        let read = |v: &Value| components(v).map(|c| c.map(|x| (x * 1000.0).round()));
        assert_eq!(read(&own), Some([23000.0, 150000.0, 240000.0, 549.0]));
        assert_eq!(
            read(&Value::str("rgb(1,2,3)")),
            Some([1000.0, 2000.0, 3000.0, 1000.0])
        );
        // Spaces ahead of a comma: for `color.new()` alone.
        assert_eq!(read(&Value::str("rgb(1 ,2,3)")), None);
        assert_eq!(read(&Value::str("rgba(1,2)")), None);
        assert_eq!(css("rgb(1 , 2 , 3)", true), Some([1.0, 2.0, 3.0, 1.0]));
        let tinted = tint(own, &Value::Num(50.0));
        assert_eq!(tinted.to_js_string().as_str(), "#1796f080");
    }

    #[test]
    fn tints() {
        let red = Value::str("#F23645FF");
        let s = |v: Value| match v {
            Value::Str(s) => s.as_str().to_string(),
            other => format!("{other:?}"),
        };
        assert_eq!(s(tint(red.clone(), &Value::Num(30.0))), "#F23645B3");
        assert_eq!(s(tint(red.clone(), &Value::Num(90.0))), "#F2364519");
        assert_eq!(s(tint(red.clone(), &Value::Num(50.5))), "#F236457E");
        assert_eq!(s(tint(Value::NA, &Value::Num(50.0))), "#00000080");
        assert_eq!(s(tint(red.clone(), &Value::NA)), "#F2364500");
        assert_eq!(s(tint(red.clone(), &Value::Num(-5.0))), "#F23645FF");
        assert_eq!(s(tint(red, &Value::Undef)), "#F23645FF");
    }

    #[test]
    fn rgb_and_gradients() {
        assert_eq!(color_bytes(255.0, 0.0, 0.0, 255.0), "#FF0000FF");
        // An out-of-range component spills into the next byte.
        assert_eq!(color_bytes(256.0, 0.0, 0.0, 255.0), "#000100FF");
        assert_eq!(color_bytes(-1.0, 0.0, 0.0, 255.0), "#FFFFFFFF");
        assert_eq!(color_bytes(1.9, f64::NAN, 0.0, 128.0), "#01000080");
        let red = components(&Value::str("#FF000080")).unwrap();
        let blue = components(&Value::str("#0000FFFF")).unwrap();
        assert_eq!(gradient(0.5, &red, &blue), "#5500A9BF");
        assert_eq!(gradient(0.0, &red, &blue), "#FF000080");
        assert_eq!(components(&Value::NA), Some([0.0; 4]));
    }
}
