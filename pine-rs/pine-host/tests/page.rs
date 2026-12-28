// SPDX-License-Identifier: AGPL-3.0-only

//! What the stock page hears of a script (`--whole-context --goes-on`), against what the
//! JavaScript engine tells it (`pine-rs/tools/pin-page.mjs`, `page-cases.txt`).

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use serde_json::{json, Map, Value};

/// The variables both engines name alike: not those of blocks and tuples, which the
/// JavaScript engine's transpiler numbers, nor the objects it hands out whole.
fn own_variables(all: &Map<String, Value>) -> Map<String, Value> {
    let numbered = |name: &str| {
        let blocks = ["if", "els", "for", "whl", "fn"];
        blocks.iter().any(|block| {
            let rest = name.strip_prefix(block).unwrap_or("");
            let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
            digits > 0 && rest[digits..].starts_with('_')
        }) || name.starts_with("temp_")
            || name.starts_with("__stock_")
            || name.contains("_$")
    };
    let plain = |v: &Value| match v {
        Value::Object(o) => o.values().all(Value::is_string),
        _ => true,
    };
    all.iter()
        .filter(|(name, v)| !numbered(name) && plain(v))
        .map(|(name, v)| (name.clone(), v.clone()))
        .collect()
}

/// The drawings of a model numbered from 0: the JavaScript engine counts those of the
/// passes ahead of the last one too.
fn renumber(model: &mut Map<String, Value>) {
    let number = |id: &Value| -> Option<(String, u64, String)> {
        let (head, rest) = id.as_str()?.rsplit_once(':')?;
        let (number, rest) = rest.split_once('#')?;
        Some((head.to_string(), number.parse().ok()?, rest.to_string()))
    };
    for list in [
        "lines",
        "labels",
        "boxes",
        "polylines",
        "linefills",
        "tables",
    ] {
        let Some(Value::Array(items)) = model.get_mut(list) else {
            continue;
        };
        for field in [&["id"][..], &["line1", "id"], &["line2", "id"]] {
            let at = |item: &Value| field.iter().fold(item.clone(), |v, f| v[f].clone());
            let mut known: Vec<u64> = items
                .iter()
                .filter_map(|item| Some(number(&at(item))?.1))
                .collect();
            known.sort_unstable();
            known.dedup();
            for item in items.iter_mut() {
                let Some((head, n, rest)) = number(&at(item)) else {
                    continue;
                };
                let rank = known.binary_search(&n).expect("its number");
                let id = field.iter().fold(&mut *item, |v, f| &mut v[f]);
                *id = json!(format!("{head}:{rank}#{rest}"));
            }
        }
    }
}

/// An answer as it is compared: what says how the process is doing left out.
fn told(message: &Value) -> Value {
    let mut message = message.clone();
    let fields = message.as_object_mut().expect("an object");
    fields.remove("reusable");
    fields.remove("goesOn");
    fields.remove("everyUpdate");
    if let Some(Value::Object(value)) = fields.get_mut("value") {
        renumber(value);
        if let Some(Value::Object(variables)) = value.get("variables") {
            let own = own_variables(variables);
            value.insert("variables".into(), Value::Object(own));
        }
    }
    numbers(&mut message);
    message
}

/// Every number as a float: `1` and `1.0` are one in JavaScript.
fn numbers(value: &mut Value) {
    match value {
        Value::Number(n) => *value = json!(n.as_f64()),
        Value::Array(items) => items.iter_mut().for_each(numbers),
        Value::Object(fields) => fields.values_mut().for_each(numbers),
        _ => {}
    }
}

#[test]
fn the_page_hears_the_same() {
    let pinned: Value = serde_json::from_str(include_str!("page-cases.json")).expect("the cases");
    let mut child = Command::new(env!("CARGO_BIN_EXE_pine-host"))
        .args(["--whole-context", "--goes-on"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("pine-host");
    let mut input = child.stdin.take().expect("its input");
    let mut lines = BufReader::new(child.stdout.take().expect("its output")).lines();
    let mut failures = Vec::new();
    for case in pinned["cases"].as_array().expect("cases") {
        for step in case["talk"].as_array().expect("steps") {
            writeln!(input, "{}", step["say"]).expect("it listens");
            let mut heard = Vec::new();
            loop {
                let line = lines.next().expect("an answer").expect("a line");
                let message: Value = serde_json::from_str(&line).expect("a message");
                if message["kind"] == "read" {
                    let question = json!([message["resource"], message["args"]]).to_string();
                    let world = step["world"].as_u64().expect("a world") as usize;
                    let reads = pinned["reads"][world].as_object();
                    let known = reads.expect("reads").iter();
                    let same = |k: &str| {
                        let mut a: Value = serde_json::from_str(k).expect("a question");
                        let mut b: Value = serde_json::from_str(&question).expect("a question");
                        numbers(&mut a);
                        numbers(&mut b);
                        a == b
                    };
                    let mut found = known.clone().filter(|(k, _)| same(k)).map(|(_, v)| v);
                    let mut answer = found.next().cloned().unwrap_or_else(|| {
                        failures.push(format!("{} asks for {question}", case["name"]));
                        json!({"error": "not pinned"})
                    });
                    answer["kind"] = json!("data");
                    answer["id"] = message["id"].clone();
                    writeln!(input, "{answer}").expect("it listens");
                    continue;
                }
                let kind = message["kind"].as_str().unwrap_or("").to_string();
                heard.push(told(&message));
                if matches!(&*kind, "done" | "error" | "reply") {
                    break;
                }
            }
            let expected = step["heard"].as_array().expect("answers").iter();
            let expected: Vec<Value> = expected.map(told).collect();
            if heard != expected {
                let at = (0..heard.len().max(expected.len()))
                    .find(|i| heard.get(*i) != expected.get(*i))
                    .expect("a difference");
                let short = |v: Option<&Value>| {
                    let text = v.map_or("nothing".into(), Value::to_string);
                    text.chars().take(1500).collect::<String>()
                };
                failures.push(format!(
                    "{} ({}), answer {at}\n  expected {}\n  got {}",
                    case["name"],
                    step["say"]["kind"],
                    short(expected.get(at)),
                    short(heard.get(at))
                ));
                break;
            }
        }
    }
    drop(input);
    child.wait().expect("an end");
    assert!(failures.is_empty(), "{}", failures.join("\n\n"));
}

/// The history of an expression on a bar that is updated is the bar before, where the
/// JavaScript engine has what the bar itself gave before.
#[test]
fn an_updated_bar_has_the_history_of_expressions() {
    let bars: Vec<Value> = (0..6)
        .map(|i| {
            let open = 1_700_000_000_000.0 + f64::from(i) * 86_400_000.0;
            let close = f64::from([3, 5, 4, 8, 7, 12][i as usize]);
            json!({"time": open, "closeTime": open + 16_200_000.0, "open": 1.0, "high": 20.0,
                "low": 1.0, "close": close, "volume": 1.0, "forming": i == 5})
        })
        .collect();
    let source = "//@version=6\nindicator(\"t\")\nplot(ta.sma(close, 2)[1])\nplot((close + 1)[1])\nplot(ta.sma(close, 2))\n";
    let market = json!({"symbol": "X", "timeframe": "1D", "symbolInfo": {"tickerid": "X"}});
    let request = json!({"mode": "live", "bars": bars, "market": market,
        "historyState": "complete"});
    let message =
        json!({"kind": "execute", "source": source, "instanceId": "x", "request": request});
    let mut child = Command::new(env!("CARGO_BIN_EXE_pine-host"))
        .args(["--whole-context", "--goes-on"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("pine-host");
    let mut input = child.stdin.take().expect("its input");
    writeln!(input, "{message}").expect("it listens");
    writeln!(input, "{}", json!({"kind": "bars", "bars": [bars[5]]})).expect("it listens");
    let lines = BufReader::new(child.stdout.take().expect("its output")).lines();
    let model = lines
        .map(|line| serde_json::from_str::<Value>(&line.expect("a line")).expect("a message"))
        .filter(|m| m["kind"] == "model" || m["kind"] == "error")
        .nth(1)
        .expect("an answer");
    let last = |i: usize| model["value"]["series"][i]["points"][5]["value"].as_f64();
    assert_eq!(
        [last(0), last(1), last(2)],
        [Some(7.5), Some(8.0), Some(9.5)],
        "{model}"
    );
    drop(input);
    child.wait().expect("an end");
}

/// A calculation that may go on keeps the state of every request, of its windows the bars
/// they can still read. A chart of the past goes on in replay alone, and keeps nothing
/// until then.
#[test]
fn what_it_goes_on_from_stays_small() {
    const DAYS: usize = 100;
    const MINUTES: usize = 240;
    let day = |i: usize| 1_700_006_400_000.0 + i as f64 * 86_400_000.0;
    let bar = |open: f64, length: f64, close: f64| {
        json!({"time": open, "closeTime": open + length, "open": close, "high": close + 1.0,
            "low": close - 1.0, "close": close, "volume": 1.0})
    };
    let price = |i: usize| 100.0 + ((i * 7919) % 1000) as f64 / 10.0;
    let mut chart: Vec<Value> = (0..DAYS)
        .map(|i| {
            bar(
                day(i),
                MINUTES as f64 * 60_000.0,
                price((i + 1) * MINUTES - 1),
            )
        })
        .collect();
    chart[DAYS - 1]["forming"] = json!(true);
    let minutes: Vec<Value> = (0..DAYS * MINUTES)
        .map(|i| {
            let open = day(i / MINUTES) + (i % MINUTES) as f64 * 60_000.0;
            bar(open, 60_000.0, price(i))
        })
        .collect();
    let windows: Vec<String> = (5..13)
        .map(|n| format!("ta.sma(close, {n}) + ta.highest(high, {n})"))
        .collect();
    let mut source = format!(
        "//@version=6\nindicator(\"t\")\nf(k) =>\n    {} + k\n",
        windows.join(" + ")
    );
    for i in 0..8 {
        source += &format!("plot(request.security(syminfo.tickerid, \"1\", f({i})))\n");
    }
    let market = json!({"symbol": "X", "timeframe": "1D", "symbolInfo": {"tickerid": "X"}});
    for (settings, goes_on) in [
        (json!({"mode": "live"}), true),
        (json!({"mode": "static", "replay": true}), true),
        (json!({"mode": "static"}), false),
    ] {
        let mut request = settings.clone();
        request["bars"] = json!(chart);
        request["market"] = market.clone();
        request["historyState"] = json!("complete");
        let mut child = Command::new(env!("CARGO_BIN_EXE_pine-host"))
            .args(["--whole-context", "--goes-on", "--memory-limit", "80"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("pine-host");
        let mut input = child.stdin.take().expect("its input");
        let mut lines = BufReader::new(child.stdout.take().expect("its output")).lines();
        let execute =
            json!({"kind": "execute", "source": source, "instanceId": "x", "request": request});
        writeln!(input, "{execute}").expect("it listens");
        let end = loop {
            let line = lines.next().expect("an answer").expect("a line");
            let message: Value = serde_json::from_str(&line).expect("a message");
            match message["kind"].as_str() {
                Some("read") => {
                    let answer = match message["resource"].as_str() {
                        Some("bars") => json!({"value": minutes}),
                        _ => json!({"value": {"tickerid": "X"}}),
                    };
                    let mut answer = answer;
                    answer["kind"] = json!("data");
                    answer["id"] = message["id"].clone();
                    writeln!(input, "{answer}").expect("it listens");
                }
                Some("done" | "error") => break message,
                _ => {}
            }
        };
        assert_eq!(end["kind"], "done", "{settings}: {end}");
        assert_eq!(end["goesOn"] == true, goes_on, "{settings}: {end}");
        drop(input);
        child.wait().expect("an end");
    }
}

/// Every update of a bar as TradingView had it (`testdata/live-20261228/README.md`): what
/// the script logs of each is the same. Of `math.random()`, the last value, each has its own.
#[test]
fn each_update_of_a_bar_is_as_on_tradingview() {
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../../testdata/live-20261228/");
    // A strategy that waits for the close logs that alone: the updates are of another.
    for (name, updates, own) in [
        ("series", "series", 1),
        ("drawings", "drawings", 0),
        ("orders", "series", 0),
        ("orders-tick", "orders-tick", 0),
    ] {
        let read = |file: String| std::fs::read_to_string(format!("{root}{file}")).expect("a file");
        let source = read(format!("{name}.pine"));
        let captured = [name, updates].map(|of| read(format!("{of}-live.csv")));
        let [wanted, rows] = [0, 1].map(|i| -> Vec<&str> {
            let lines = captured[i].lines().skip(1);
            lines
                .filter_map(|line| Some(line.split_once(",\"")?.1.trim_end_matches('"')))
                .collect()
        });
        let field = |row: &str, k: usize| -> f64 {
            let values = row.split_once('|').expect("a row").1;
            values
                .split(',')
                .nth(k)
                .expect("a value")
                .parse()
                .expect("a number")
        };
        let bar = |row: &str, open: bool| {
            let mut bar = json!({"time": field(row, 0), "closeTime": field(row, 1), "open": field(row, 2),
                "high": field(row, 3), "low": field(row, 4), "close": field(row, 5), "volume": field(row, 6)});
            if open {
                bar["forming"] = json!(true);
            }
            bar
        };
        // The day before is the history the chart starts with. A bar outside the window has
        // only its last row: it was open before that.
        let past = rows
            .iter()
            .take_while(|row| field(row, 0) < 1_798_400_000_000.0)
            .count();
        let mut chart: Vec<Value> = rows[..past].iter().map(|row| bar(row, false)).collect();
        let mut messages = vec![
            json!({"kind": "execute", "source": source, "instanceId": "x",
            "request": {"mode": "live", "bars": chart, "historyState": "complete",
            "market": {"symbol": "TWSE:2330", "timeframe": "5", "symbolInfo": {"tickerid": "TWSE:2330",
                "timezone": "Asia/Taipei", "session": "0900-1330", "mintick": 5, "pricescale": 1, "minmove": 5}}}}),
        ];
        for row in &rows[past..] {
            let over = field(row, 7) as u32 & 2 != 0;
            let updates: &[bool] = match (row.contains("BASE"), over) {
                (true, _) => &[true, false],
                (_, true) => &[false],
                _ => &[true],
            };
            for open in updates {
                let next = bar(row, *open);
                let last = chart.last_mut().expect("a bar");
                let before = last["time"].clone();
                if before == next["time"] {
                    *last = next;
                } else {
                    chart.push(next);
                }
                let tail: Vec<&Value> = chart
                    .iter()
                    .filter(|b| b["time"].as_f64() >= before.as_f64())
                    .collect();
                messages.push(json!({"kind": "bars", "bars": tail}));
            }
        }
        let mut child = Command::new(env!("CARGO_BIN_EXE_pine-host"))
            .args(["--whole-context", "--goes-on"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("pine-host");
        let mut input = child.stdin.take().expect("its input");
        let mut lines = BufReader::new(child.stdout.take().expect("its output")).lines();
        let mut logged: Vec<String> = Vec::new();
        for message in messages {
            writeln!(input, "{message}").expect("it listens");
            loop {
                let line = lines.next().expect("an answer").expect("a line");
                let said: Value = serde_json::from_str(&line).expect("a message");
                match said["kind"].as_str() {
                    Some("logs") => {
                        logged.extend(said["value"].as_array().expect("lines").iter().map(|line| {
                            let text = line["text"].as_str().expect("a text");
                            text.split_once("] ").map_or(text, |t| t.1).to_string()
                        }))
                    }
                    Some("done") => break,
                    Some("error") => panic!("{name}: {said}"),
                    _ => {}
                }
            }
        }
        assert_eq!(logged.len(), wanted.len(), "{name}");
        // The captured bars are not all TradingView had: averages settle on the first day.
        for (i, row) in wanted.iter().enumerate().skip(46) {
            let cut = |line: &str| -> Vec<String> {
                let values: Vec<String> = line.split(',').map(String::from).collect();
                values[..values.len() - own].to_vec()
            };
            assert_eq!(cut(&logged[i]), cut(row), "{name}, line {i}");
        }
        drop(input);
        child.wait().expect("an end");
    }
}
