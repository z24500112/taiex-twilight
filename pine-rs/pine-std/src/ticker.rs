// SPDX-License-Identifier: AGPL-3.0-only

//! `ticker.*` and the tickers with settings (`web/src/pine-tickers.ts`, the
//! `ticker` namespace of the bundle): what a script writes, what a request
//! asks the host for, and what the engine reads off the text.
//!
//! A ticker is a symbol (`TWSE:2330`), a symbol with settings
//! (`={"adjustment":"splits","symbol":"TWSE:2330"}`), and either of them with a
//! price chart: `…;heikinashi`, `…;renko-2-wicks` within the engine,
//! TradingView's own text (`={"inputs":{…},"symbol":…,"type":"BarSetRenko@…"}`)
//! for a script.

use pine_vm::value::{number_to_string, string_to_number};
use pine_vm::{RunError, Value};

use crate::json::{quote, Json};

type Result<T = Value> = std::result::Result<T, RunError>;
type Entries = Vec<(String, Json)>;

/// `JSON.parse` throws there, with a text of V8's own.
fn unreadable() -> RunError {
    RunError::new("not supported yet: a ticker that is not JSON after its \"=\"")
}

/// How the bars of a ticker are made of its candles.
#[derive(Debug, Clone, PartialEq)]
pub enum Chart {
    Standard,
    HeikinAshi,
    LineBreak(f64),
    Renko {
        size: Size,
        wicks: bool,
        ohlc: bool,
    },
    /// The reversal: a price, or a percentage.
    Kagi(Size),
    PointFigure {
        high_low: bool,
        size: Size,
        reversal: f64,
    },
}

/// The size of a box.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Size {
    Price(f64),
    Atr(f64),
    Percent(f64),
}

impl Chart {
    /// `usesPriceSpans`: its bars follow the price, not the clock.
    pub fn price_spans(&self) -> bool {
        !matches!(self, Chart::Standard | Chart::HeikinAshi)
    }

    pub fn is_renko(&self) -> bool {
        matches!(self, Chart::Renko { .. })
    }
}

/// What a ticker asks for (`pineTickerContext`).
#[derive(Debug, Clone, PartialEq)]
pub struct Ticker {
    pub symbol: String,
    /// `regular`, `extended`.
    pub session: Option<String>,
    /// `none`, `splits`, `dividends`.
    pub adjustment: Option<String>,
    pub currency: Option<String>,
    pub chart: Chart,
}

/// `taiwanPineTickerPattern`:
/// `/^(?:(TWSE(?:_DLY)?|TPEX):)?([0-9]{4}|00[0-9]{2,4}[A-Z]?)$/i`.
pub fn is_taiwan(ticker: &str) -> bool {
    let code = match ticker.split_once(':') {
        None => ticker,
        Some((prefix, code)) => {
            let known = ["TWSE", "TWSE_DLY", "TPEX"];
            if !known.iter().any(|p| p.eq_ignore_ascii_case(prefix)) {
                return false;
            }
            code
        }
    };
    let digits = code.bytes().take_while(u8::is_ascii_digit).count();
    let rest = &code[digits..];
    let letter = rest.len() == 1 && rest.bytes().all(|b| b.is_ascii_alphabetic());
    digits == 4 && rest.is_empty()
        || code.starts_with("00") && (4..=6).contains(&digits) && (rest.is_empty() || letter)
}

/// `chartSeparator`: where the price chart starts. The name of an economic
/// fund has two semicolons of its own.
fn separator(ticker: &str) -> Option<usize> {
    let last = ticker.rfind(';')?;
    if ticker.starts_with("={") && ticker.rfind('}').is_some_and(|b| last < b) {
        return None;
    }
    let fund = ticker
        .get(..5)
        .is_some_and(|p| p.eq_ignore_ascii_case("FUND:"));
    if fund {
        let first = ticker.find(';')?;
        let second = ticker[first + 1..].find(';').map(|i| first + 1 + i);
        if second.is_none_or(|s| s == last) {
            return None;
        }
    }
    Some(last)
}

const HEIKIN_ASHI: &str = "BarSetHeikenAshi@tv-basicstudies-60!";
const RENKO: &str = "BarSetRenko@tv-prostudies-73!";
const LINE_BREAK: &str = "BarSetPriceBreak@tv-prostudies-34!";
const POINT_FIGURE: &str = "BarSetPnF@tv-prostudies-73!";
const KAGI: &str = "BarSetKagi@tv-prostudies-73!";

fn is_safe_integer(n: f64) -> bool {
    n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0
}

/// `chartTickerSuffix`: a price chart's inputs as the engine writes them.
fn suffix_of(ty: Option<&Json>, inputs: &Json) -> Option<String> {
    let Json::Obj(entries) = inputs else {
        return None;
    };
    let ty = ty?.text()?;
    let count = entries.len();
    let text = |key: &str| inputs.get(key).and_then(Json::text);
    let positive = |key: &str| match inputs.get(key) {
        Some(Json::Num(n)) if n.is_finite() && *n > 0.0 => Some(*n),
        _ => None,
    };
    let whole = |key: &str| positive(key).filter(|n| is_safe_integer(*n));
    let n = number_to_string;
    match (ty, count) {
        (HEIKIN_ASHI, 0) => return Some("heikinashi".into()),
        (LINE_BREAK, 1) => {
            if let Some(lines) = whole("lb") {
                return Some(format!("linebreak-{}", n(lines)));
            }
        }
        (KAGI, 1) => {
            if let Some(reversal) = positive("reversalAmount") {
                return Some(format!("kagi-{}", n(reversal)));
            }
        }
        (KAGI, 2) if text("style") == Some("PercentageLTP") => {
            if let Some(percent) = positive("percentageLTP") {
                return Some(format!("kagi-pct-{}", n(percent)));
            }
        }
        _ => {}
    }
    let grid = match text("style") {
        Some("Traditional") => n(positive("boxSize")?),
        Some("ATR") => format!("atr-{}", n(whole("atrLength").filter(|l| *l <= 100.0)?)),
        Some("PercentageLTP") => format!("pct-{}", n(positive("percentageLTP")?)),
        _ => return None,
    };
    if count != 4 {
        return None;
    }
    match (ty, text("sources")) {
        (RENKO, Some(source @ ("Close" | "OHLC"))) => {
            let Some(Json::Bool(wicks)) = inputs.get("wicks") else {
                return None;
            };
            let wicks = if *wicks { "-wicks" } else { "" };
            let ohlc = if source == "OHLC" { "-ohlc" } else { "" };
            Some(format!("renko-{grid}{wicks}{ohlc}"))
        }
        (POINT_FIGURE, Some(source @ ("Close" | "HL"))) => {
            let reversal = whole("reversalAmount")?;
            let source = source.to_lowercase();
            Some(format!("pnf-{source}-{grid}-{}", n(reversal)))
        }
        _ => None,
    }
}

/// `internalPineTickerID`: TradingView's text of a price chart as the
/// engine's own, any other ticker as it is.
pub fn internal(ticker: &str) -> Result<String> {
    if !ticker.starts_with("={") || !ticker.contains("\"inputs\"") {
        return Ok(ticker.to_string());
    }
    let value = Json::parse(&ticker[1..]).ok_or_else(unreadable)?;
    let own = || Ok(ticker.to_string());
    let (Json::Obj(entries), Some(inputs)) = (&value, value.get("inputs")) else {
        return own();
    };
    let Some(suffix) = suffix_of(value.get("type"), inputs).filter(|_| entries.len() == 3) else {
        return own();
    };
    match value.get("symbol") {
        // A destination with settings of its own (`ticker.inherit`) stays a text.
        Some(Json::Str(s)) if s.starts_with("={") => {
            let inner = Json::Obj(vec![("symbol".into(), Json::Str(s.clone()))]);
            Ok(format!("={};{suffix}", inner.to_text()))
        }
        Some(Json::Str(s)) => Ok(format!("{s};{suffix}")),
        Some(object) if object.get("symbol").and_then(Json::text).is_some() => {
            Ok(format!("={};{suffix}", object.to_text()))
        }
        _ => own(),
    }
}

/// `tickerLeaf`: the symbol under all the settings.
fn leaf(value: &Json) -> Option<String> {
    let mut value = value.clone();
    loop {
        value = match value {
            Json::Str(s) if s.starts_with("={") => Json::parse(&s[1..])?,
            Json::Str(s) => return Some(s),
            Json::Obj(_) => value.get("symbol")?.clone(),
            _ => return None,
        };
    }
}

/// `nestedHeikinAshiError(6)`.
pub const NESTED_HEIKIN_ASHI: &str =
    "Invalid indicator properties. Please remove the indicator from the chart and add it again.";

/// `invalidNestedHeikinAshi`: Heikin Ashi of a ticker with settings within its
/// settings.
pub fn invalid_nested_heikin_ashi(ticker: &str) -> bool {
    if !ticker.starts_with("={") || !ticker.contains(HEIKIN_ASHI) {
        return false;
    }
    let Some(value) = Json::parse(&ticker[1..]) else {
        return false;
    };
    let none = Json::Obj(Vec::new());
    let inputs = match value.get("inputs") {
        None | Some(Json::Null) => &none,
        Some(inputs) => inputs,
    };
    if suffix_of(value.get("type"), inputs).as_deref() != Some("heikinashi") {
        return false;
    }
    let symbol = match value.get("symbol") {
        Some(Json::Str(s)) => Some(s.as_str()),
        Some(object) => object.get("symbol").and_then(Json::text),
        None => None,
    };
    symbol.is_some_and(|s| {
        s.starts_with("={") && leaf(&Json::Str(s.to_string())).is_some_and(|l| is_taiwan(&l))
    })
}

/// In which order TradingView writes the inputs of a price chart.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Order {
    Constructor,
    Descending,
    Ascending,
}

/// `chartTickerInputs`, each value as TradingView writes it: a size with a
/// decimal point, a count without.
fn inputs(chart: &Chart) -> Vec<(&'static str, String)> {
    let count = |n: f64| number_to_string(n);
    let size = |n: f64| match n.fract() == 0.0 && n.abs() < 1e21 {
        true => format!("{n:.1}"),
        false => number_to_string(n),
    };
    let text = |s: &str| format!("\"{s}\"");
    let mut out: Vec<(&'static str, String)> = Vec::new();
    let (grid, sources, wicks) = match chart {
        Chart::Standard | Chart::HeikinAshi => return out,
        Chart::LineBreak(lines) => return vec![("lb", count(*lines))],
        Chart::Kagi(Size::Percent(n)) => {
            return vec![
                ("percentageLTP", count(*n)),
                ("style", text("PercentageLTP")),
            ]
        }
        Chart::Kagi(Size::Price(n) | Size::Atr(n)) => return vec![("reversalAmount", size(*n))],
        Chart::Renko {
            size: grid,
            wicks,
            ohlc,
        } => (grid, if *ohlc { "OHLC" } else { "Close" }, Some(*wicks)),
        Chart::PointFigure {
            high_low,
            size: grid,
            reversal,
        } => {
            out.push(("reversalAmount", count(*reversal)));
            (grid, if *high_low { "HL" } else { "Close" }, None)
        }
    };
    if let Size::Price(n) = grid {
        out.push(("boxSize", size(*n)));
    }
    out.push(("sources", text(sources)));
    if let Size::Percent(n) = grid {
        out.push(("percentageLTP", count(*n)));
    }
    if let Some(wicks) = wicks {
        out.push(("wicks", wicks.to_string()));
    }
    let style = match grid {
        Size::Price(_) => "Traditional",
        Size::Atr(_) => "ATR",
        Size::Percent(_) => "PercentageLTP",
    };
    out.push(("style", text(style)));
    if let Size::Atr(n) = grid {
        out.push(("atrLength", count(*n)));
    }
    out
}

/// `nativePineTickerID`: a price chart of a listed Taiwan stock as
/// TradingView writes it, any other ticker as it is.
fn native(ticker: &str, order: Order, preserve_base: bool) -> Result<String> {
    let own = || Ok(ticker.to_string());
    let Some(at) = separator(ticker) else {
        return own();
    };
    let (base, suffix) = (&ticker[..at], &ticker[at + 1..]);
    let known = ["renko-", "linebreak-", "kagi-", "pnf-"];
    if suffix != "heikinashi" && !known.iter().any(|p| suffix.starts_with(p)) {
        return own();
    }
    let symbol = match !preserve_base && base.starts_with("={") {
        true => Json::parse(&base[1..]).ok_or_else(unreadable)?,
        false => Json::Str(base.to_string()),
    };
    if !leaf(&symbol).is_some_and(|s| is_taiwan(&s)) {
        return own();
    }
    let chart = parse_chart(suffix)?;
    let ty = match chart {
        Chart::Standard => return own(),
        Chart::HeikinAshi => HEIKIN_ASHI,
        Chart::LineBreak(_) => LINE_BREAK,
        Chart::Renko { .. } => RENKO,
        Chart::Kagi(_) => KAGI,
        Chart::PointFigure { .. } => POINT_FIGURE,
    };
    let mut inputs = inputs(&chart);
    if order != Order::Constructor {
        inputs.sort_unstable_by_key(|(k, _)| *k);
    }
    if order == Order::Descending {
        inputs.reverse();
    }
    let mut out = String::from("={\"inputs\":{");
    for (i, (key, value)) in inputs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        quote(key, &mut out);
        out.push(':');
        out.push_str(value);
    }
    out.push_str("},\"symbol\":");
    symbol.write(&mut out);
    out.push_str(",\"type\":");
    quote(ty, &mut out);
    out.push('}');
    Ok(out)
}

/// `syminfo.tickerid` on the bars of a price chart.
pub fn of_price_chart(ticker: &str) -> Result<String> {
    native(&internal(ticker)?, Order::Ascending, false)
}

/// `setPineTickerCurrency`: the ticker with its prices in a currency, or as
/// they are traded.
pub fn in_currency(ticker: &str, currency: Option<&str>) -> Result<String> {
    let own = internal(ticker)?;
    let (base, chart) = own.split_at(separator(&own).unwrap_or(own.len()));
    let mut entries = match base.starts_with("={") {
        false => vec![("symbol".to_string(), Json::Str(base.to_string()))],
        true => match Json::parse(&base[1..]) {
            Some(Json::Obj(entries)) => entries,
            _ => return Err(unreadable()),
        },
    };
    let settings = entries.len();
    entries.retain(|(k, _)| k != "currency-id");
    let text = match currency {
        None if entries.len() == settings => return Ok(ticker.to_string()),
        None => match &entries[..] {
            [(_, Json::Str(symbol))] => symbol.clone(),
            [_] => return Err(unreadable()),
            _ => format!("={}", Json::object(entries).to_text()),
        },
        Some(currency) => {
            entries.push(("currency-id".into(), Json::Str(currency.to_string())));
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            format!("={}", Json::object(entries).to_text())
        }
    };
    native(&format!("{text}{chart}"), Order::Constructor, false)
}

/// `[\de.+-]+`: a finite number above zero.
fn amount(text: &str) -> Option<f64> {
    let known = |c: char| c.is_ascii_digit() || matches!(c, 'e' | '.' | '+' | '-');
    if text.is_empty() || !text.chars().all(known) {
        return None;
    }
    Some(string_to_number(text)).filter(|n| n.is_finite() && *n > 0.0)
}

/// `boxSize`: the length of an ATR is checked before it is truncated.
fn box_size(text: &str) -> Option<Size> {
    if let Some(raw) = text.strip_prefix("atr-") {
        let n = amount(raw)?;
        return (1.0..=100.0).contains(&n).then(|| Size::Atr(n.trunc()));
    }
    match text.strip_prefix("pct-") {
        Some(raw) => amount(raw).map(Size::Percent),
        None => amount(text).map(Size::Price),
    }
}

/// `[1-9]\d*`, a safe integer.
fn whole(text: &str) -> Option<f64> {
    let digits = !text.starts_with('0') && text.bytes().all(|b| b.is_ascii_digit());
    (digits && !text.is_empty())
        .then(|| string_to_number(text))
        .filter(|n| is_safe_integer(*n))
}

/// `parseChart`.
fn parse_chart(style: &str) -> Result<Chart> {
    let parsed = || {
        if let Some(lines) = style.strip_prefix("linebreak-") {
            return whole(lines).map(Chart::LineBreak);
        }
        if let Some(rest) = style.strip_prefix("renko-") {
            let ohlc = rest.strip_suffix("-ohlc");
            let rest = ohlc.unwrap_or(rest);
            let wicks = rest.strip_suffix("-wicks");
            return Some(Chart::Renko {
                size: box_size(wicks.unwrap_or(rest))?,
                wicks: wicks.is_some(),
                ohlc: ohlc.is_some(),
            });
        }
        if let Some(rest) = style.strip_prefix("kagi-") {
            return Some(Chart::Kagi(match rest.strip_prefix("pct-") {
                Some(percent) => Size::Percent(amount(percent)?),
                None => Size::Price(amount(rest)?),
            }));
        }
        let rest = style.strip_prefix("pnf-")?;
        let (high_low, rest) = match rest.strip_prefix("hl-") {
            Some(rest) => (true, rest),
            None => (false, rest.strip_prefix("close-")?),
        };
        let (size, reversal) = rest.rsplit_once('-')?;
        Some(Chart::PointFigure {
            high_low,
            size: box_size(size)?,
            reversal: whole(reversal)?,
        })
    };
    match style {
        "standard" => Ok(Chart::Standard),
        "heikinashi" => Ok(Chart::HeikinAshi),
        _ => {
            parsed().ok_or_else(|| RunError::new(format!("相容性缺口：尚未實作 {style} 價格轉換")))
        }
    }
}

/// `pineTickerContext`.
pub fn parse(ticker: &str) -> Result<Ticker> {
    let ticker = internal(ticker)?;
    let at = separator(&ticker);
    let base = at.map_or(&ticker[..], |i| &ticker[..i]);
    let mut out = Ticker {
        symbol: base.to_string(),
        session: None,
        adjustment: None,
        currency: None,
        chart: parse_chart(at.map_or("standard", |i| &ticker[i + 1..]))?,
    };
    if !base.starts_with("={") {
        return Ok(out);
    }
    let value = Json::parse(&base[1..]).ok_or_else(unreadable)?;
    let (Some(symbol), Json::Obj(entries)) = (value.get("symbol").and_then(Json::text), &value)
    else {
        return Err(RunError::new("Pine ticker 缺少商品代號"));
    };
    out.symbol = symbol.to_string();
    let stock = is_taiwan(symbol);
    for (key, given) in entries {
        match (&**key, given) {
            ("symbol", _) => {}
            ("session", Json::Str(s)) if s == "regular" || s == "extended" => {
                out.session = Some(s.clone());
            }
            ("adjustment", Json::Str(s)) if matches!(&**s, "none" | "dividends" | "splits") => {
                out.adjustment = Some(s.clone());
            }
            ("currency-id", Json::Str(s)) if !s.is_empty() => {
                out.currency = Some(s.to_uppercase());
            }
            // They only change what a future is.
            ("backadjustment", Json::Str(s)) if stock && s == "default" => {}
            ("settlement-as-close", Json::Bool(_)) if stock => {}
            _ => {
                let given = match given {
                    Json::Str(s) => s.clone(),
                    Json::Num(n) => number_to_string(*n),
                    Json::Obj(_) => "[object Object]".to_string(),
                    Json::Arr(_) => return Err(unreadable()),
                    Json::Null | Json::Bool(_) => given.to_text(),
                };
                return Err(RunError::new(format!(
                    "相容性缺口：尚未提供 ticker {key}={given} 的資料"
                )));
            }
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------
// The bundle's own reading of a ticker.

/// `zp`: the symbol of a ticker with settings, and those.
fn settings(ticker: &str) -> (String, Entries) {
    let parsed = ticker
        .starts_with("={")
        .then(|| Json::parse(&ticker[1..]))
        .flatten();
    if let Some(Json::Obj(mut entries)) = parsed {
        let symbol = entries
            .iter()
            .position(|(k, v)| k == "symbol" && v.text().is_some());
        if let Some(i) = symbol {
            if let (_, Json::Str(symbol)) = entries.remove(i) {
                return (symbol, entries);
            }
        }
    }
    (ticker.to_string(), Vec::new())
}

/// `C_`: a symbol with settings, by their names.
fn with_settings(symbol: String, mut entries: Entries) -> String {
    if entries.is_empty() {
        return symbol;
    }
    entries.push(("symbol".into(), Json::Str(symbol)));
    entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    format!("={}", Json::object(entries).to_text())
}

/// `To`: the symbol without its settings, and the price chart (`modifier`).
pub fn symbol_and_chart(ticker: &str) -> Result<(String, Option<String>)> {
    let t = internal(ticker)?;
    let at = t.rfind(';').filter(|e| *e > 0 && *e != t.len() - 1);
    let Some(at) = at else {
        return Ok((settings(&t).0, None));
    };
    let chart = t[at + 1..].to_lowercase();
    let known = ["linebreak-", "renko-", "kagi-", "pnf-"];
    let is_chart =
        matches!(&*chart, "heikinashi" | "standard") || known.iter().any(|p| chart.starts_with(p));
    Ok(match is_chart {
        true => (settings(&t[..at]).0, Some(chart)),
        false => (settings(&t).0, None),
    })
}

/// `CE`: the ticker without its price chart, and that.
fn base_and_chart(ticker: &str) -> Result<(String, Option<String>)> {
    let t = internal(ticker)?;
    let chart = symbol_and_chart(&t)?.1;
    let base = match &chart {
        Some(_) => t[..t.rfind(';').expect("a chart")].to_string(),
        None => t,
    };
    Ok((base, chart))
}

/// `replaceChartTicker`.
fn replace_chart(ticker: &str, suffix: &str) -> Result<String> {
    let t = internal(ticker)?;
    let base = separator(&t).map_or(&t[..], |i| &t[..i]);
    native(&format!("{base};{suffix}"), Order::Constructor, false)
}

/// `_coerce`: na is an empty text.
fn text(args: &[Value], i: usize) -> String {
    match args.get(i) {
        None | Some(Value::Undef | Value::Null) => String::new(),
        Some(Value::Num(n)) if n.is_nan() => String::new(),
        Some(v) => v.to_js_string().as_str().to_string(),
    }
}

fn number(args: &[Value], i: usize) -> f64 {
    string_to_number(&text(args, i))
}

/// `syminfo.prefix(symbol)` and `syminfo.ticker(symbol)` (`RE`): the parts of a
/// ticker before and after its first colon, both empty without one.
pub fn part(args: &[Value], after: bool) -> Result {
    let missing = args.first().is_none_or(Value::is_missing);
    let ticker = match missing {
        true => String::new(),
        false => symbol_and_chart(&text(args, 0))?.0,
    };
    let parts = ticker.split_once(':').unwrap_or(("", ""));
    Ok(Value::str(if after { parts.1 } else { parts.0 }))
}

fn done(ticker: Result<String>) -> Result {
    ticker.map(|t| Value::str(&t))
}

/// `_applyModifiers`: the settings the arguments from `first` on give.
fn apply(mut entries: Entries, args: &[Value], first: usize) -> Entries {
    let mut set = |key: &str, value: Option<Json>| {
        let known = entries.iter().position(|(k, _)| k == key);
        match (known, value) {
            (Some(i), Some(value)) => entries[i].1 = value,
            (None, Some(value)) => entries.push((key.into(), value)),
            (Some(i), None) => {
                entries.remove(i);
            }
            (None, None) => {}
        }
    };
    match text(args, first).as_str() {
        "" => {}
        "regular" => set("session", None),
        session => set("session", Some(Json::Str(session.into()))),
    }
    match text(args, first + 1).as_str() {
        "" => {}
        adjustment => set("adjustment", Some(Json::Str(adjustment.into()))),
    }
    match text(args, first + 2).as_str() {
        "on" => set("backadjustment", Some(Json::Str("default".into()))),
        "off" => set("backadjustment", None),
        _ => {}
    }
    match text(args, first + 3).as_str() {
        "on" => set("settlement-as-close", Some(Json::Bool(true))),
        "off" => set("settlement-as-close", Some(Json::Bool(false))),
        _ => {}
    }
    entries
}

/// The `ticker` functions a compile-time check runs (`evaluateTicker`).
pub fn evaluate(method: &str, args: &[Value]) -> Option<String> {
    let value = match method {
        "new" => new(args),
        "modify" => modify(args),
        "inherit" => inherit(args),
        "standard" => standard(args),
        "heikinashi" => heikinashi(args),
        _ => return None,
    };
    match value {
        Ok(Value::Str(s)) => Some(s.as_str().to_string()),
        _ => None,
    }
}

/// `ticker.new(prefix, ticker, session, adjustment, backadjustment,
/// settlement_as_close)`.
pub fn new(args: &[Value]) -> Result {
    let (prefix, ticker) = (text(args, 0), text(args, 1));
    let symbol = match (prefix.is_empty(), ticker.is_empty()) {
        (false, false) => format!("{prefix}:{ticker}"),
        (false, true) => prefix,
        (true, _) => ticker,
    };
    let settings = apply(Vec::new(), args, 2);
    Ok(Value::str(&with_settings(symbol, settings)))
}

/// `ticker.modify(tickerid, session, adjustment, …)`.
pub fn modify(args: &[Value]) -> Result {
    let (base, chart) = base_and_chart(&text(args, 0))?;
    let (symbol, entries) = settings(&base);
    let ticker = with_settings(symbol, apply(entries, args, 1));
    done(match chart {
        Some(chart) => native(&format!("{ticker};{chart}"), Order::Descending, false),
        None => Ok(ticker),
    })
}

/// `ticker.inherit(from_tickerid, symbol)`.
pub fn inherit(args: &[Value]) -> Result {
    let (base, chart) = base_and_chart(&text(args, 0))?;
    let entries = settings(&base).1;
    let bare = entries.is_empty();
    let ticker = with_settings(text(args, 1), entries);
    done(match chart.filter(|c| c != "standard") {
        Some(chart) => native(&format!("{ticker};{chart}"), Order::Descending, bare),
        None => Ok(ticker),
    })
}

/// `ticker.standard(symbol)`; for one that is left out the compiler passes
/// `syminfo.tickerid`.
pub fn standard(args: &[Value]) -> Result {
    if matches!(args.first(), None | Some(Value::Undef | Value::Null)) {
        return Err(RunError::new(
            "not supported yet: ticker.standard() of a value the symbol does not have",
        ));
    }
    done(symbol_and_chart(&text(args, 0)).map(|(symbol, _)| symbol))
}

/// `ticker.heikinashi(symbol)`.
pub fn heikinashi(args: &[Value]) -> Result {
    let (base, _) = base_and_chart(&text(args, 0))?;
    let ticker = format!("{base};heikinashi");
    done(native(&ticker, Order::Constructor, false))
}

/// `boxId`: the size of a box as the engine writes it.
fn box_id(name: &str, style: &str, value: f64) -> Result<String> {
    let mode = match style {
        "ATR" => "atr-",
        "PercentageLTP" => "pct-",
        _ => "",
    };
    let raw = number_to_string(value);
    let above = value.is_finite() && value > 0.0;
    if above && (mode != "atr-" || (1.0..=100.0).contains(&value)) {
        return Ok(format!("{mode}{raw}"));
    }
    Err(RunError::new(match mode {
        "atr-" => format!(
            "Invalid value of the 'param' argument ({raw}) in the 'renko' function. It must be in the range [1..100]."
        ),
        "pct-" => format!("{name} 的百分比格距必須是正數"),
        _ => format!("{name} 的固定方格尺寸必須是正數"),
    }))
}

/// `ticker.renko(symbol, style, param, request_wicks, source)`.
pub fn renko(args: &[Value]) -> Result {
    let (style, param) = (text(args, 1), number(args, 2));
    let source = match text(args, 4) {
        s if s.is_empty() => "Close".to_string(),
        s => s,
    };
    if !matches!(&*style, "Traditional" | "ATR" | "PercentageLTP")
        || !matches!(&*source, "Close" | "OHLC")
    {
        return Err(RunError::new(format!(
            "相容性缺口：ticker.renko 的 {style} / {source} 尚未實作"
        )));
    }
    let size = box_id("ticker.renko", &style, param)?;
    let wicks = if text(args, 3) == "true" {
        "-wicks"
    } else {
        ""
    };
    let ohlc = if source == "OHLC" { "-ohlc" } else { "" };
    let suffix = format!("renko-{size}{wicks}{ohlc}");
    done(replace_chart(&text(args, 0), &suffix))
}

/// `ticker.kagi(symbol, reversal, style)`.
pub fn kagi(args: &[Value]) -> Result {
    let reversal = number(args, 1);
    let percent = match text(args, 2).as_str() {
        "" | "Traditional" => "",
        "PercentageLTP" => "pct-",
        style => {
            return Err(RunError::new(format!(
                "相容性缺口：ticker.kagi 的 {style} 反轉幅度尚未實作"
            )))
        }
    };
    if !reversal.is_finite() || reversal <= 0.0 {
        return Err(RunError::new("ticker.kagi 的反轉幅度必須是正數"));
    }
    let suffix = format!("kagi-{percent}{}", number_to_string(reversal));
    done(replace_chart(&text(args, 0), &suffix))
}

/// `ticker.linebreak(symbol, number_of_lines)`.
pub fn linebreak(args: &[Value]) -> Result {
    let lines = number(args, 1);
    if !is_safe_integer(lines) || lines < 1.0 {
        return Err(RunError::new("linebreak 的 number_of_lines 必須是正整數"));
    }
    let suffix = format!("linebreak-{}", number_to_string(lines));
    done(replace_chart(&text(args, 0), &suffix))
}

/// `ticker.pointfigure(symbol, source, style, param, reversal)`.
pub fn pointfigure(args: &[Value]) -> Result {
    let (source, style) = (text(args, 1), text(args, 2));
    let (param, reversal) = (number(args, 3), number(args, 4));
    if !matches!(&*style, "Traditional" | "ATR" | "PercentageLTP") {
        return Err(RunError::new(format!(
            "相容性缺口：ticker.pointfigure 的 {style} 方格尺寸尚未實作"
        )));
    }
    if source != "close" && source != "hl" {
        return Err(RunError::new("ticker.pointfigure 的來源需為 hl 或 close"));
    }
    if !is_safe_integer(reversal) || reversal < 1.0 {
        return Err(RunError::new("ticker.pointfigure 的反轉格數必須是正整數"));
    }
    let size = box_id("ticker.pointfigure", &style, param)?;
    let suffix = format!("pnf-{source}-{size}-{}", number_to_string(reversal));
    done(replace_chart(&text(args, 0), &suffix))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPLIT: &str = r#"={"adjustment":"splits","symbol":"TWSE:2330"}"#;

    #[test]
    fn listed_stocks() {
        for t in [
            "2330",
            "TWSE:2330",
            "twse_dly:2330",
            "TPEX:6488",
            "TWSE:0050",
            "TWSE:00631L",
            "TWSE:006208",
        ] {
            assert!(is_taiwan(t), "{t}");
        }
        for t in ["TWSE:TAIEX", "AAPL", "NASDAQ:2330", "TWSE:23300", "", SPLIT] {
            assert!(!is_taiwan(t), "{t}");
        }
    }

    #[test]
    fn settings_of_a_ticker() {
        let t = parse(SPLIT).unwrap();
        assert_eq!(
            (&*t.symbol, t.adjustment.as_deref()),
            ("TWSE:2330", Some("splits"))
        );
        assert_eq!(t.chart, Chart::Standard);
        let t = parse(&format!("{SPLIT};renko-pct-0.75-wicks-ohlc")).unwrap();
        assert_eq!(
            t.chart,
            Chart::Renko {
                size: Size::Percent(0.75),
                wicks: true,
                ohlc: true
            }
        );
        let t = parse("FUND:TWSE_2330;NET_INCOME;FY").unwrap();
        assert_eq!(t.symbol, "FUND:TWSE_2330;NET_INCOME;FY");
        for (ticker, message) in [
            ("TWSE:2330;renko-0", "相容性缺口：尚未實作 renko-0 價格轉換"),
            (
                r#"={"adjustment":"x","symbol":"TWSE:2330"}"#,
                "相容性缺口：尚未提供 ticker adjustment=x 的資料",
            ),
            (r#"={"session":"regular"}"#, "Pine ticker 缺少商品代號"),
        ] {
            assert_eq!(parse(ticker).unwrap_err().message, message);
        }
    }

    /// A price chart's two texts lead to each other.
    #[test]
    fn both_texts_of_a_price_chart() {
        for suffix in [
            "heikinashi",
            "linebreak-3",
            "renko-50",
            "renko-atr-14-wicks",
            "renko-pct-0.7-ohlc",
            "kagi-0.7",
            "kagi-pct-2",
            "pnf-hl-0.5-3",
            "pnf-close-atr-14-2",
            "pnf-close-pct-1.5-2",
        ] {
            for base in ["TWSE:2330", SPLIT] {
                let own = format!("{base};{suffix}");
                for order in [Order::Constructor, Order::Ascending, Order::Descending] {
                    let text = native(&own, order, false).unwrap();
                    assert!(text.starts_with("={\"inputs\""), "{text}");
                    assert_eq!(internal(&text).unwrap(), own);
                    assert_eq!(parse(&text).unwrap(), parse(&own).unwrap());
                }
            }
        }
        // Another market's keep the engine's text.
        assert_eq!(
            native("AAPL;renko-2", Order::Constructor, false).unwrap(),
            "AAPL;renko-2"
        );
    }

    #[test]
    fn heikin_ashi_within_settings() {
        let inner = r#"={\"adjustment\":\"splits\",\"symbol\":\"TWSE:2330\"}"#;
        let nested = format!(r#"={{"inputs":{{}},"symbol":"{inner}","type":"{HEIKIN_ASHI}"}}"#);
        assert!(invalid_nested_heikin_ashi(&nested));
        let own = native(&format!("{SPLIT};heikinashi"), Order::Constructor, false).unwrap();
        assert!(!invalid_nested_heikin_ashi(&own));
        assert!(!invalid_nested_heikin_ashi("TWSE:2330"));
    }
}
