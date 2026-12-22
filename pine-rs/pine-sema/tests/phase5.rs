// SPDX-License-Identifier: AGPL-3.0-only

//! Phase 5 end to end: strings, colours, arrays, user-defined types and
//! enums, on values the JavaScript engine gave for the same scripts and
//! bars (`pine-rs/tools/dump-transpiled.mjs <script> 4 --raw`, the bars of
//! DESIGN.md §0.3). Each test names the trap of DESIGN.md §4 it pins.

use pine_sema::{compile, CompileError};
use pine_vm::{Bar, BarData, Value, Vm};

fn bars(n: usize) -> Vec<Bar> {
    let t0 = 1_767_574_800_000.0;
    (0..n)
        .map(|i| {
            let f = i as f64;
            Bar {
                time: t0 + f * 86_400_000.0,
                close_time: t0 + f * 86_400_000.0 + 16_200_000.0,
                open: 100.0 + f,
                high: 102.0 + f + (i % 3) as f64,
                low: 98.0 + f - (i % 2) as f64,
                close: 98.0 + f + ((i * 7) % 5) as f64,
                volume: 1000.0 + 10.0 * f,
            }
        })
        .collect()
}

fn source(body: &str) -> String {
    format!("//@version=6\nindicator(\"T\")\n{body}\n")
}

/// Each plot's points as text (numbers by JavaScript's `String`, strings as
/// they are), with the point's colour.
fn run(body: &str, n: usize) -> Vec<Vec<(String, String)>> {
    let program = compile(&source(body)).unwrap_or_else(|e| panic!("{e}"));
    let mut vm = Vm::new(&program, BarData::new(bars(n)));
    vm.run().unwrap_or_else(|e| panic!("{e}"));
    vm.into_state()
        .plots
        .ordered()
        .into_iter()
        .map(|e| {
            e.data
                .iter()
                .map(|p| (text(&p.value), text(&p.color())))
                .collect()
        })
        .collect()
}

fn text(v: &Value) -> String {
    match v {
        Value::Undef => "<undefined>".into(),
        other => other.to_js_string().as_str().to_string(),
    }
}

fn values(plot: &[(String, String)]) -> Vec<&str> {
    plot.iter().map(|(v, _)| v.as_str()).collect()
}

fn colours(plot: &[(String, String)]) -> Vec<&str> {
    plot.iter().map(|(_, c)| c.as_str()).collect()
}

fn run_error(body: &str, n: usize) -> String {
    let program = compile(&source(body)).unwrap_or_else(|e| panic!("{e}"));
    let mut vm = Vm::new(&program, BarData::new(bars(n)));
    vm.run().expect_err("an error").message
}

fn refused(body: &str) -> String {
    match compile(&source(body)) {
        Err(e @ CompileError::Unsupported { .. }) => e.to_string(),
        Err(e) => panic!("not a refusal: {e}"),
        Ok(_) => panic!("compiled"),
    }
}

/// T42, T43: `str.tostring` (10 digits half even), `str.format`
/// (`#,##0.###` half even, `{n,number,pattern}`), UTF-16 length.
#[test]
fn tostring_and_format() {
    let p = run(
        "s = str.tostring(close / 3)\nplot(s, \"s\")\nt = str.format(\"{0} and {1,number,#.##}\", close, close/7)\nplot(t, \"t\")\nplot(str.length(t), \"len\")",
        3,
    );
    assert_eq!(
        values(&p[0]),
        ["32.6666666667", "33.6666666667", "34.6666666667"]
    );
    assert_eq!(
        values(&p[1]),
        ["98 and 14", "101 and 14.43", "104 and 14.86"]
    );
    assert_eq!(values(&p[2]), ["9", "13", "13"]);
}

/// T42: `format.volume`, `format.percent`, booleans and na in `str.format`.
#[test]
fn formats() {
    let p = run(
        "a = str.tostring(close * 1001.37, format.volume)\nplot(a, \"a\")\ng = str.format(\"{0}|{1}|{2,number,0.00}\", a, close > 100, close / 3)\nplot(g, \"g\")\ns = str.format(\"{0}|{1}|{2}|{3,number,#.#}|{4}\", true, na, \"x\", 2.25, close)\nplot(s, \"s\")\nt = str.tostring(true, \"#.#\") + str.tostring(na) + str.tostring(1e21) + str.tostring(-0.0)\nplot(t, \"t\")",
        3,
    );
    assert_eq!(values(&p[0]), ["98.134K", "101.138K", "104.142K"]);
    assert_eq!(
        values(&p[1]),
        [
            "98.134K|false|32.67",
            "101.138K|true|33.67",
            "104.142K|true|34.67"
        ]
    );
    assert_eq!(values(&p[2])[0], "true|NaN|x|2.2|98");
    assert_eq!(values(&p[3])[0], "trueNaN1E210");
}

/// T44: `replace_all` with an empty target, `replace`'s occurrence,
/// `repeat`, full Unicode case mapping, `trim` of U+0000–U+0020, fractional
/// `substring` positions, `tonumber`.
#[test]
fn string_functions() {
    let p = run(
        "u = str.replace_all(\"abc\", \"\", \"-\") + str.replace(\"aXbXc\", \"X\", \"_\", 1) + str.repeat(\"ab\", 3, \",\")\nplot(u, \"u\")\nv = str.upper(\"straße\") + str.lower(\"ΑΣ\") + \"|\" + str.trim(\"  x\\t\") + \"|\" + str.substring(\"hello\", 1.7, 3.2)\nplot(v, \"v\")\nplot(str.tonumber(\" 12.5 \") + str.pos(\"hello\", \"l\"), \"w\")\nplot(str.tonumber(\"1e3\"), \"n\")",
        2,
    );
    assert_eq!(values(&p[0])[0], "-a-b-c-aXb_cab,ab,ab");
    assert_eq!(values(&p[1])[0], "STRASSEας|x|el");
    assert_eq!(values(&p[2])[0], "14.5");
    assert_eq!(values(&p[3])[0], "NaN");
}

/// T46: `color.new` of a constant shade and transparency is folded (the
/// transparency truncated: 50.5 → 50, `80`), not otherwise (`7E`);
/// `from_gradient`, `rgb` with spill, `r`/`t`.
#[test]
fn colours_and_tints() {
    let p = run(
        "c = color.new(color.red, 50.5)\nd = color.new(close > 100 ? color.red : color.blue, 50.5)\ne = color.from_gradient(close, 95, 110, color.new(color.red, 20), color.blue)\nf = color.rgb(close, 300, -2.5, 33.3)\nplot(close, \"c\", color = c)\nplot(close, \"d\", color = d)\nplot(close, \"e\", color = e)\nplot(close, \"f\", color = f)\nplot(color.t(c) + color.r(e) * 1000, \"h\")",
        3,
    );
    assert_eq!(colours(&p[0]), ["#F2364580"; 3]);
    assert_eq!(colours(&p[1]), ["#2962FF7E", "#F236457E", "#F236457E"]);
    assert_eq!(colours(&p[2]), ["#C24071D6", "#964A99E0", "#6E52BEEA"]);
    assert_eq!(colours(&p[3]), ["#622CFFFF", "#652CFFFF", "#682CFFFF"]);
    assert_eq!(values(&p[4]), ["194050", "150050", "110050"]);
}

/// T46 (found by the phase-5 fuzzer): the fold needs the type checker's
/// `const` qualifier, and `na` is `simple` there: a colour built with `na`
/// is not constant, so `color.new(v4, 99.9)` keeps 99.9 (`00`, not `03`).
#[test]
fn tint_of_a_simple_colour_is_not_folded() {
    let p = run(
        "v4 = color.rgb(17.9, na, 300)\nf(p) => color.new(v4, 99.9)\nplot(close, \"c\", color = f(1))",
        2,
    );
    assert_eq!(colours(&p[0]), ["#11002C00"; 2]);
    // `color.from_gradient` is `series` for the type checker (fuzzer): not
    // folded either (`7E`, 50.5).
    let p = run(
        "v4 = color.new(color.from_gradient(1e-7, 95, 100, color.red, color.red), 50.5)\nplot(close, \"c\", color = v4)",
        1,
    );
    assert_eq!(colours(&p[0]), ["#F236457E"]);
}

/// T86: a function returning a bare constant getter returns the getter
/// function itself (refused); IIFEs and operators call it.
#[test]
fn returned_getter_is_refused() {
    assert!(refused("f(p) => color.teal\nplot(close, color = f(1))").contains("constant getter"));
    assert!(refused("f(p) => math.pi\nplot(f(1))").contains("constant getter"));
    let p = run("f(p) => math.pi * 2\nplot(f(1), \"b\")", 1);
    assert_eq!(values(&p[0]), ["6.283185307179586"]);
}

/// T87: errors raised with a source line get the frames of the user calls
/// they leave (`at f():4 at #main():6`), only when the source names one of
/// the framed built-ins' words.
#[test]
fn builtin_error_frames() {
    assert_eq!(
        run_error(
            "f(s) =>\n    str.substring(s, 3, 1)\ns = str.tostring(close)\nx = bar_index > 1 ? f(s) : str.substring(s, 0, 2)\nplot(x, \"x\")",
            4
        ),
        "RE10124 · Error on bar 2: Invalid value '3' for 'begin_pos' parameter of the 'str.substring' function. It must be >= 0 or lower than the 'end_pos': (1)..（第 4 行） at f():4 at #main():6"
    );
    // No framed word in the source: the call is not tagged.
    assert_eq!(
        run_error("f(v) =>\n    close[v]\nx = f(bar_index > 2 ? -1 : 0)\nplot(x, \"x\")", 5),
        "RE10007 · Error on bar 3: Invalid number of bars back specified in the history-referencing operator. It accepts a value between 0 and 10000.（第 4 行）"
    );
    assert_eq!(
        run_error(
            "x = str.repeat(\"ab\", bar_index > 1 ? 2.5 : 1, \"-\")\nplot(x, \"x\")",
            3
        ),
        "Invalid array length"
    );
}

/// T40: arrays — `array.from` of ints is an int array (`join` truncates),
/// a float one joins with Java `Double.toString`, live `for … in`, v6
/// negative indices.
#[test]
fn arrays() {
    let p = run(
        "var a = array.new<float>(0)\na.push(close)\nif a.size() > 5\n    a.shift()\nb = array.from(1, 2, 3)\nc = array.from(1.5, close)\ns = 0.0\nfor x in a\n    s += x\nfor [i, x] in b\n    s += i * x\nplot(s, \"s\")\nplot(str.tostring(a), \"a\")\nplot(array.join(b, \",\"), \"j\")\nplot(c.join(\"|\"), \"jc\")\nplot(str.format(\"{0}|{1}\", b, c), \"f\")\nplot(a.get(-1), \"g\")",
        4,
    );
    assert_eq!(values(&p[0]), ["106", "207", "311", "413"]);
    assert_eq!(values(&p[1])[3], "[98, 101, 104, 102]");
    assert_eq!(values(&p[2])[0], "1,2,3");
    assert_eq!(values(&p[3])[1], "1.5|101.0");
    assert_eq!(values(&p[4])[0], "[1, 2, 3]|[1.5, 98.0]");
    assert_eq!(values(&p[5]), ["98", "101", "104", "102"]);
}

/// T40: array errors — out of range (`vt`, bare), `set` (RE10045 with its
/// line), a method `first()` (RE10108 without one), na (RE10052), `$.iter`
/// of na, and `?.set?.()` of a receiver the transformer does not type (no
/// line at all, fuzzer).
#[test]
fn array_errors() {
    assert_eq!(
        run_error("c = array.new_float(2, 1.5)\nplot(c.get(5), \"c\")", 1),
        "Index 5 is out of bounds, array size is 2."
    );
    assert_eq!(
        run_error("var a = array.new_float(3, 1.0)\nif bar_index > 2\n    a.set(9, 1)\nplot(a.get(0), \"z\")", 5),
        "RE10045 · Error on bar 3: In 'array.set()' function. Index 9 is out of bounds, array size is 3.（第 5 行） at #main():5"
    );
    assert_eq!(
        run_error(
            "var a = array.new_float()\nz = bar_index > 2 ? a.first() : 0.0\nplot(z, \"z\")",
            5
        ),
        "RE10108 · Error on bar 3: Cannot call `first()` if array is empty."
    );
    assert_eq!(
        run_error(
            "array<float> a = na\nplot(bar_index > 1 ? a.size() : 0, \"s\")",
            4
        ),
        "RE10052 · Error on bar 2: Cannot call array methods when id of array is na.（第 4 行）"
    );
    assert_eq!(
        run_error("array<float> a = na\ns = 0.0\nif bar_index > 1\n    for x in a\n        s += x\nplot(s, \"s\")", 4),
        "$.iter is not a function or its return value is not iterable"
    );
    assert_eq!(
        run_error("arr = str.split(\"a\", \",\")\nf() =>\n    arr.set(1, \"x\")\n    1\nplot(f(), \"s\")", 2),
        "RE10045 · Error on bar 0: In 'array.set()' function. Index 1 is out of bounds, array size is 1."
    );
}

/// T41, T22, T87: user-defined types — defaults (number NaN, string "",
/// bool false), guarded fields where the type checker types the object,
/// plain members on a `copy()`, field history of a `var` and a per-bar
/// object, reference equality.
#[test]
fn user_types() {
    let p = run(
        "type Q\n    float y = 2.0\ntype P\n    float x = 1.5\n    int n\n    Q q\n    string s\n    bool b\n    color c = color.red\nvar p = P.new(close)\np.n := nz(p.n) + 1\np.s += \"a\"\np.q := Q.new()\np.q.y += 1\nv = p.q.y\nq = P.new(open, 2, s = \"z\")\nr = q.copy()\nr.x := 5\nr.n += 3\nw = r.x + r.n + q.x + p.x[1] + (bar_index > 1 ? q.x[1] : 0)\ns = close > open ? p : q\nP u = na\nplot(p.n + v, \"t\")\nplot(w, \"w\")\nplot(s.x, \"s\")\nplot(p.s + str.tostring(p.b) + q.s, \"ps\")\nplot(close, \"c\", color = p.c)\nplot(na(u) ? 1 : 0, \"u\")\nplot(p == s ? 1 : 0, \"e\")",
        4,
    );
    assert_eq!(values(&p[0]), ["4", "5", "6", "7"]);
    assert_eq!(values(&p[1]), ["NaN", "209", "311", "313"]);
    assert_eq!(values(&p[2]), ["100", "101", "98", "103"]);
    assert_eq!(values(&p[3])[1], "aafalsez");
    assert_eq!(colours(&p[4])[0], "#F23645FF");
    assert_eq!(values(&p[6]), ["0", "0", "1", "0"]);
    assert_eq!(
        run_error(
            "type P\n    float x = 1.5\nq = P.new(open)\nplot(q.x[1], \"h\")",
            2
        ),
        "Error on bar 0: Cannot access the 'P.x' field of an undefined object. The object is 'na'."
    );
    // `nz(q[1].x)`: the history inside a `param` record stays a bare name.
    assert!(
        refused("type P\n    float x = 1.5\nq = P.new(open)\nplot(nz(q[1].x))")
            .contains("field of a history")
    );
}

/// T9: enum members are their titles (`str.tostring`, `==`, switch).
#[test]
fn enums() {
    let p = run(
        "enum Dir\n    up = \"Up\"\n    down\n    flat = \"Flat level\"\nDir d = close > open ? Dir.up : Dir.down\ns = d == Dir.up ? \"u\" : \"d\"\nvar Dir k = Dir.flat\nk := bar_index % 2 == 0 ? Dir.up : k\nx = switch d\n    Dir.up => 1\n    Dir.down => -1\n    => 0\nplot(str.tostring(d) + s + str.tostring(k), \"d\")\nplot(x, \"x\")",
        4,
    );
    assert_eq!(values(&p[0]), ["downdUp", "downdUp", "UpuUp", "downdUp"]);
    assert_eq!(values(&p[1]), ["-1", "-1", "1", "-1"]);
}

/// `array.param` is `Series.from(x).get(n)` (as `str.param`, `color.param`):
/// `array.from(bar_index)` in a function captures nothing (fuzzer: the L2
/// trace had a `$argument_bar_index` the JavaScript engine has not).
#[test]
fn array_arguments_capture_nothing() {
    let program = compile(&source(
        "var arr = array.new<float>(0)\nf(p) =>\n    arr.push(bar_index)\n    a = array.from(p, bar_index, 1e-7)\n    a.size()\nplot(f(close))",
    ))
    .unwrap_or_else(|e| panic!("{e}"));
    assert!(program.functions[0].captures.is_empty());
}

/// T75 extends to the namespace calls of phase 5: `str.tostring(c and
/// b[0])` passes the series object's member (`undefined`, printed
/// "undefined", fuzzer): refused.
#[test]
fn logical_history_operand_in_string_calls_is_refused() {
    assert!(
        refused("b = close > open\nplot(str.tostring(barstate.ishistory and b[0]))")
            .contains("`and`/`or`")
    );
}

/// T97 with T26: `o.f[k]` of a global per-bar object inside a function is
/// the field of the copy of `o` captured at entry (`$argument_let.glb1_o`;
/// fuzzer: the L2 trace had that frame variable).
#[test]
fn field_history_in_a_function_captures_the_object() {
    let program = compile(&source(
        "type T\n    float x = 1.5\no = T.new(close)\nf(p) =>\n    p + (bar_index > 2 ? o.x[1] : 0)\nplot(f(close))",
    ))
    .unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(program.functions[0].captures.len(), 1);
    let p = run(
        "type T\n    float x = 1.5\no = T.new(close)\nf(p) =>\n    p + (bar_index > 2 ? o.x[1] : 0)\nplot(f(close))",
        5,
    );
    assert_eq!(values(&p[0]), ["98", "101", "104", "206", "207"]);
}

/// User methods are functions (`$M_m`) called with the receiver first
/// (its record hoisted after the other arguments'); a method's frame is its
/// Pine name (`bump():8`).
#[test]
fn methods() {
    let p = run(
        "type P\n    float x = 1.5\n    int n = 0\nmethod bump(P this, float d) =>\n    this.n += 1\n    this.x + d\nmethod twice(float v) => v * 2\nvar p = P.new(close)\na = p.bump(1.0)\nr = p.copy()\nb = r.bump(2.0)\nc = close.twice()\nd = bump(p, 3.0)\nplot(a + b + c + d, \"a\")\nplot(p.n, \"n\")",
        4,
    );
    assert_eq!(values(&p[0]), ["496", "502", "508", "504"]);
    assert_eq!(values(&p[1]), ["2", "4", "6", "8"]);
    assert!(run_error(
        "type P\n    float x = 1.5\n    int n = 0\nmethod bump(P this, float d = 1.0) =>\n    this.n += 1\n    s = str.substring(\"abc\", bar_index > 3 ? 5 : 0)\n    this.x + d + str.length(s)\nvar p = P.new(close)\na = bar_index > 2 ? p.bump() : 0.0\nplot(a, \"a\")",
        6
    )
    .ends_with("（第 8 行） at bump():8 at #main():11"));
    assert!(refused("method get(float v) => v\nplot(close.get())").contains("built-in method"));
}

/// T102: maps — `map.new<K, V>` is `map.new('V', 'K')`, a missing key is
/// NaN (`""` in a string map), `put`/`remove` return the old value or NaN,
/// keys naming the same colour are one key, insertion order, `keys()` and
/// `values()` arrays, `size` of na is 0, other methods RE10037.
#[test]
fn maps() {
    let p = run(
        "var m = map.new<string, float>()\nm.put(\"a\", close)\nmap.put(m, str.tostring(bar_index % 3), open)\nx = m.get(\"zz\")\nk = m.keys()\nv = map.values(m)\ns = 0.0\nfor [key, val] in m\n    s += val\nn = m.size()\nc = m.contains(\"1\")\nr = m.remove(\"q\")\nm2 = m.copy()\nm2.clear()\nvar c2 = map.new<color, int>()\nc2.put(#ff0000, 1)\nc2.put(color.red, 2)\nplot(n + s, \"n\")\nplot(str.tostring(x) + str.tostring(c) + str.tostring(r) + str.tostring(k) + str.tostring(v) + str.tostring(c2.get(#FF0000)), \"s\")\nplot(m2.size(), \"m2\")",
        4,
    );
    assert_eq!(values(&p[0]), ["200", "305", "411", "412"]);
    assert_eq!(values(&p[1])[0], "NaNfalseNaN[a, 0][98, 100]1");
    assert_eq!(
        values(&p[1])[3],
        "NaNtrueNaN[a, 0, 1, 2][102, 103, 101, 102]1"
    );
    assert_eq!(values(&p[2]), ["0"; 4]);
    assert_eq!(
        run_error("map<string, int> m = na\na = m.size() + map.size(m)\nplot(bar_index > 2 ? m.get(\"x\") : a, \"e\")", 5),
        "RE10037 · Error on bar 3: Cannot call map methods when id of map is na.（第 5 行）"
    );
}

/// T91 inside functions: an annotated collection parameter is typed by its
/// annotation (`setFunctionParamStaticTypes`): receiver form with the
/// function's frames; an unannotated one keeps the name's outer type
/// (here none: `?.get?.()`).
#[test]
fn arrays_as_arguments() {
    let program = compile(&source(
        "f(array<float> a) =>\n    a.push(close)\n    a.size()\ng(b) =>\n    b.get(0) + array.get(b, 0)\nvar arr = array.new<float>(1, 5.0)\nn = f(arr)\nm = g(arr)\nplot(n + m, \"n\")",
    ))
    .unwrap_or_else(|e| panic!("{e}"));
    let dump = program.dump();
    assert!(dump.contains("$argument_0.array.push("), "{dump}");
    assert!(dump.contains("$argument_0?.array.get("), "{dump}");
    let p = run(
        "f(array<float> a) =>\n    a.push(close)\n    a.size()\ng(b) =>\n    b.get(0) + array.get(b, 0)\nvar arr = array.new<float>(1, 5.0)\nn = f(arr)\nm = g(arr)\nplot(n + m, \"n\")",
        3,
    );
    assert_eq!(values(&p[0]), ["12", "13", "14"]);
}

/// T105: array statistics as the bundle computes them (plain sums,
/// `stdev` NaN on a negative biased variance, percentiles over the length
/// with na, stable `sort_indices`, `standardize` NaN/ones, binary searches
/// with NaN last, `some`/`every` by truthiness).
#[test]
fn array_statistics() {
    let p = run(
        "var a = array.new<float>(0)\na.push(bar_index % 3 == 0 ? na : close * (bar_index % 2 == 0 ? 1 : -0.5))\nb = array.from(3.0, 1.0, 2.0, 2.0, na, 5.0)\nc = array.from(\"b\", \"a\", \"b\")\ns1 = a.stdev() + array.stdev(a, false) + a.variance() + array.variance(a, false)\ns2 = a.range() + nz(a.median()) + nz(b.mode()) + a.percentrank(0)\ns3 = b.percentile_nearest_rank(40) + b.percentile_linear_interpolation(55) + nz(array.covariance(b, b, false))\ns4 = str.tostring(b.sort_indices(order.descending)) + str.tostring(a.standardize()) + c.mode()\ns5 = b.binary_search(2.0) + b.binary_search_leftmost(2.0) + b.binary_search_rightmost(2.0)\ns6 = str.tostring(a.some()) + str.tostring(array.every(b))\nplot(s1, \"s1\")\nplot(s2, \"s2\")\nplot(s3, \"s3\")\nplot(s4, \"s4\")\nplot(s5, \"s5\")\nplot(s6, \"s6\")",
        5,
    );
    assert_eq!(
        values(&p[0]),
        [
            "NaN",
            "NaN",
            "18089.18549769332",
            "18089.18549769332",
            "13510.198418626063"
        ]
    );
    assert_eq!(values(&p[1]), ["NaN"; 5]);
    assert_eq!(
        values(&p[3])[4],
        "[4, 5, 0, 3, 2, 1][NaN, -1.4141914888, 0.7002528824, NaN, 0.7139386064]b"
    );
    assert_eq!(values(&p[4]), ["7"; 5]);
    assert_eq!(
        values(&p[5]),
        [
            "falsefalse",
            "truefalse",
            "truefalse",
            "truefalse",
            "truefalse"
        ]
    );
}

/// T95: `T.new(...)` and `obj.copy()` are calls on an optional chain,
/// effects for dead-code removal (an unused `x = T.new(...)` stays, and
/// keeps what it reads); a guarded field read is pure (an unused `w = z.x`
/// of a na `z` goes, with its error); a field assignment is an effect.
#[test]
fn dead_code_of_objects() {
    let program = compile(&source(
        "type P\n    float x = 1.5\nP z = na\nq = P.new(close)\nunused1 = P.new(close * 2)\nunused2 = q.copy()\nunused3 = bar_index > 3 ? z.x : 0.0\nunused5 = z.x\nplot(close, \"c\")",
    ))
    .unwrap_or_else(|e| panic!("{e}"));
    let dump = program.dump();
    assert!(dump.contains("init glb1_unused1 = P.new("), "{dump}");
    assert!(
        dump.contains("init glb1_unused2 = glb1_q?.copy()"),
        "{dump}"
    );
    assert!(!dump.contains("init glb1_unused3"), "{dump}");
    assert!(!dump.contains("init glb1_unused5"), "{dump}");
    assert!(!dump.contains("init glb1_z"), "{dump}");
    assert_eq!(
        run_error(
            "type P\n    float x = 1.5\nP z = na\nunused5 = z.x\nz.x := 3\nplot(close, \"c\")",
            2
        ),
        "Error on bar 0: Cannot access the 'P.x' field of an undefined object. The object is 'na'."
    );
}

/// T106: `format.mintick` reads the symbol (`market.symbolInfo`): digits of
/// the price scale when `minmove / pricescale` is the tick, a fraction
/// snapped to the tick grid first, half up.
#[test]
fn mintick_format() {
    let program = compile(&source(
        "v = switch bar_index % 4\n    0 => close / 7\n    1 => 2.675\n    2 => -1.005\n    => 0.004999\nplot(str.tostring(v, format.mintick), \"s\")",
    ))
    .unwrap_or_else(|e| panic!("{e}"));
    let mut vm = Vm::new(&program, BarData::new(bars(4)));
    vm.state.syminfo = pine_vm::SymInfo {
        mintick: Some(0.01),
        minmove: Some(1.0),
        pricescale: Some(100.0),
        timezone: None,
    };
    vm.run().unwrap();
    let state = vm.into_state();
    let plots = state.plots.ordered();
    let got: Vec<String> = plots[0].data.iter().map(|p| text(&p.value)).collect();
    assert_eq!(got, ["14.00", "2.68", "-1.00", "0.00"]);
}

/// T107: arrays of objects (`array.new<T>` is the untyped `array.new`); an
/// element's field is a plain member (`a.get(0).x`: the type checker does
/// not type the element), so `undefined.x` is JavaScript's TypeError.
#[test]
fn arrays_of_objects() {
    let p = run(
        "type P\n    float x = 1.5\n    int n = 0\nvar a = array.new<P>()\na.push(P.new(close))\nif a.size() > 3\n    a.shift()\ns = 0.0\nfor o in a\n    s += o.x\nf = a.get(0).x\nb = array.new<P>(2, P.new(open))\ng = b.first().x + array.get(b, 1).x\nl = a.last()\nplot(s + f + g + l.n, \"s\")",
        5,
    );
    assert_eq!(values(&p[0]), ["396", "499", "605", "614", "623"]);
    assert_eq!(
        run_error(
            "type P\n    float x = 1.5\nc = array.from(P.new(close), P.new(open))\nw = bar_index > 3 ? c.get(1.5).x : c.get(1).x\nplot(w, \"s\")",
            6
        ),
        "Cannot read properties of undefined (reading 'x')"
    );
    assert!(
        refused("type P\n    float x = 1.5\na = array.new<P>()\na.sort()\nplot(1)")
            .contains("array of objects")
    );
    // Objects of another type, numbers into an array of objects, objects
    // into a float array: the type checker's errors, refused.
    for src in [
        "type P\n    float x = 1.5\ntype Q\n    int k = 1\na = array.new<P>()\na.push(Q.new())\nplot(1)",
        "type P\n    float x = 1.5\na = array.new<P>()\na.push(1)\nplot(1)",
        "type P\n    float x = 1.5\na = array.new<float>()\narray.push(a, P.new())\nplot(1)",
    ] {
        assert!(refused(src).contains("value"), "{src}");
    }
}

/// T84: a function's own `switch` (`return (() => {…})()`) is walked twice
/// like its own return expression: a parameter's history in a lazy operand
/// of an arm is a record of its current value, taken when evaluated.
#[test]
fn switch_tail_is_walked_twice() {
    let p = run(
        "f(p) =>\n    switch bar_index % 2\n        0 => bar_index > 1 ? nz(p[1]) : -1\n        => p\nplot(f(bar_index * 10), \"a\")",
        8,
    );
    assert_eq!(
        values(&p[0]),
        ["-1", "10", "0", "30", "20", "50", "40", "70"]
    );
}

/// T108: matrices (`Ut`): element-wise `sum`/`diff` with a matrix or a
/// number, the statistics skip NaN, `reshape` pads with NaN, rows print by
/// JavaScript's `join`.
#[test]
fn matrices() {
    let p = run(
        "a = matrix.new<int>(2, 3, 1)\na.set(1, 1, 4)\nb = matrix.new<float>(2, 3, 0.5)\ns1 = a.sum(b)\ns2 = a.sum(2)\ns3 = matrix.diff(a, b)\ns4 = a.diff(na)\nplot(str.tostring(s1) + \"|\" + str.tostring(s2) + \"|\" + str.tostring(s3) + \"|\" + str.tostring(s4), \"s\")\nplot(a.avg() + a.min() * 10 + a.max() * 100, \"n\")",
        2,
    );
    assert_eq!(
        values(&p[0])[0],
        "[1.5, 1.5, 1.5]\n[1.5, 4.5, 1.5]|[3, 3, 3]\n[3, 6, 3]|[0.5, 0.5, 0.5]\n[0.5, 3.5, 0.5]|[NaN, NaN, NaN]\n[NaN, NaN, NaN]"
    );
    assert_eq!(values(&p[1]), ["411.5", "411.5"]);
    let p = run(
        "m = matrix.new<int>(2, 3, 1)\nm.set(0, 0, 5)\nm.set(1, 2, 7)\nm.reshape(3, 2)\na = str.tostring(m)\nm.reshape(4, 2)\nb = str.tostring(m)\nm.reshape(1, 3)\nplot(a + \"|\" + b + \"|\" + str.tostring(m), \"s\")",
        1,
    );
    assert_eq!(
        values(&p[0]),
        ["[5, 1]\n[1, 1]\n[1, 7]|[5, 1]\n[1, 1]\n[1, 7]\n[NaN, NaN]|[5, 1, 1]"]
    );
    let p = run(
        "m = matrix.new<float>(2, 3, 0)\nm.set(0, 1, close)\nm.set(1, 2, open)\nm.reverse()\nm.swap_rows(0, 1)\nm.swap_columns(0, 2)\nc = m.copy()\nc.set(0, 0, 42)\nplot(str.tostring(m) + \"|\" + str.tostring(c), \"s\")",
        2,
    );
    assert_eq!(
        values(&p[0]),
        [
            "[0, 98, 0]\n[0, 0, 100]|[42, 98, 0]\n[0, 0, 100]",
            "[0, 101, 0]\n[0, 0, 101]|[42, 101, 0]\n[0, 0, 101]"
        ]
    );
    // `remove_row` is `splice(r, 1)`: negative from the end, a fraction
    // truncated; an empty row prints `[]`.
    let p = run(
        "m = matrix.new<float>(1.5, 2, 1)\nm.remove_row(-1)\nm.remove_row(0.7)\nn = matrix.new<float>()\nn.add_row(0, na)\nn.add_row(1)\nplot(str.tostring(m) + str.tostring(m.rows()) + \"|\" + str.tostring(n) + str.tostring(n.rows()), \"s\")",
        1,
    );
    assert_eq!(values(&p[0]), ["0|[]\n[]2"]);
}

/// T108: the errors: index keys that are not array indices read
/// `undefined` (JavaScript's TypeError), the bundle's own messages, the
/// na receiver (RE10053; a na second matrix of `concat` is the plain
/// error); writes that would leave holes are refused at run time.
#[test]
fn matrix_errors() {
    assert_eq!(
        run_error(
            "m = matrix.new<float>(2, 3, 1)\nx = m.get(1.5, 0)\nplot(x, \"a\")",
            1
        ),
        "Cannot read properties of undefined (reading '0')"
    );
    assert_eq!(
        run_error(
            "m = matrix.new<float>(2, 3, 1)\nx = m.get(2, 0)\nplot(x, \"a\")",
            1
        ),
        "Row index 2 is out of bounds, matrix has 2 rows."
    );
    assert_eq!(
        run_error(
            "m = matrix.new<float>(2, 2, 1)\nm.add_row(5)\nplot(m.rows(), \"a\")",
            1
        ),
        "Index 5 is out of bounds. Insertion requires 0 <= index <= 2."
    );
    assert_eq!(
        run_error("m = matrix.new<float>(2, 2.5, 1)\nplot(m.rows(), \"a\")", 1),
        "Invalid array length"
    );
    assert_eq!(
        run_error("matrix<float> m = na\nplot(m.rows(), \"a\")", 1),
        "RE10053 · Error on bar 0: Cannot call matrix methods when id of matrix is na.（第 4 行）"
    );
    assert_eq!(
        run_error("a = matrix.new<float>(2, 2, 1)\nmatrix<float> b = na\nc = a.concat(b)\nplot(c.rows(), \"s\")", 1),
        "matrix.concat() cannot use a matrix ID that is 'na'."
    );
    assert!(run_error(
        "m = matrix.new<float>(2, 2, 1)\nm.swap_rows(0, 5)\nplot(m.rows(), \"s\")",
        1
    )
    .starts_with("not supported yet: matrix.swap_rows() outside the matrix"));
    for src in [
        "m = matrix.new<float>(2, 2)\nx = m.pinv()\nplot(1)",
        "m = matrix.new<float>(2, 2)\nfor r in m\n    m.set(0, 0, 1)\nplot(1)",
        "m = matrix.new<float>(2, 2)\nm.add_row(0, array.from(\"a\", \"b\"))\nplot(1)",
        "m = matrix.new<string>(2, 2)\nplot(m.avg())",
        "m = matrix.new<int>(2, 2, 1.5)\nplot(1)",
    ] {
        refused(src);
    }
}

/// T108: `for row in m` iterates copies of the rows (`_matrixRows`), each
/// typed by its first element (`Ic`).
#[test]
fn matrix_rows_in_for_in() {
    let p = run(
        "var m = matrix.new<float>(1, 3, 1.0)\nif m.rows() < 4\n    m.add_row(m.rows(), array.from(close, open, 2.5))\ns = 0.0\nfor row in m\n    s += row.sum() + row.size()\nt = \"\"\nfor [i, r] in m\n    t += str.tostring(i) + \":\" + str.tostring(r) + \";\"\n    if i == 1\n        break\nn = matrix.new<int>(2, 2, 3)\nfor r in n\n    r.push(1)\n    s += r.size()\nplot(s, \"s\")\nplot(t, \"t\")",
        2,
    );
    assert_eq!(values(&p[0]), ["215.5", "423"]);
    assert_eq!(values(&p[1])[0], "0:[1, 1, 1];1:[98, 100, 2.5];");
}

/// T109: `str.format_time` (`R_`): a na time is the epoch, the default zone
/// is the symbol's (UTC without one here), a na format prints nothing,
/// quoted text (`''` a quote), the week fields of the US calendar.
#[test]
fn format_time() {
    let p = run(
        "plot(str.format_time(time, \"yyyy-MM-dd\", \"Asia/Taipei\") + \"|\" + str.format_time(time) + \"|\" + str.format_time(time_close + 123, \"yyyy-MM-dd'T'HH:mm:ss.SSSXXX\", \"UTC+0\") + \"|\" + str.format_time(int(na), \"yyyy-MM-dd HH:mm\", \"Asia/Taipei\"), \"s\")",
        1,
    );
    assert_eq!(
        values(&p[0]),
        ["2026-01-05|2026-01-05T01:00:00+0000|2026-01-05T05:30:00.123Z|1970-01-01 08:00"]
    );
    let p = run(
        "plot(str.format_time(time, \"EEEE MMMM D w W F u k K Z X XX G Y YY L LLL zzzz\", \"GMT+0530\") + str.format_time(time, \"w Y\", \"GMT-12\"), \"s\")",
        1,
    );
    assert_eq!(
        values(&p[0]),
        ["Monday January 5 2 2 1 1 6 6 +0530 +05 +0530 AD 2026 26 1 Jan GMT+05:302 2026"]
    );
    let p = run(
        "z = bar_index > 1 ? \"UTC+8\" : \"GMT-0330\"\nf = bar_index % 2 == 0 ? \"HH:mm 'o''clock'\" : na\nplot(str.format_time(time, f, z) + \"|\", \"s\")",
        3,
    );
    assert_eq!(values(&p[0]), ["21:30 o'clock|", "|", "09:00 o'clock|"]);
    assert_eq!(
        run_error("plot(str.format_time(time, \"yyyy bb\"), \"s\")", 1),
        "Invalid `format` value for the str.format_time() function: `yyyy bb`."
    );
    // `str.format`'s `{n,date,…}`/`{n,time,…}`: a finite number in UTC,
    // else the placeholder as written.
    let p = run(
        "plot(str.format(\"{0,date,yyyy-MM-dd HH:mm}|{0,time,HH:mm:ssZ}|{1,date,yyyy}|{2,date,yyyy}|{0,date}|{0,date, EEE}|{3,time,HH}\", time, na, \"x\"), \"s\")",
        1,
    );
    assert_eq!(
        values(&p[0]),
        ["2026-01-05 01:00|01:00:00+0000|{1,date,yyyy}|{2,date,yyyy}|{0,date}| Mon|{3,time,HH}"]
    );
    assert!(
        refused("plot(str.format_time(time, \"yyyy\", \"America/New_York\"), \"s\")")
            .contains("time zone")
    );
}

/// T110: functions returning objects and arrays: the same object each call
/// for a `var` one, a new one otherwise; the transformer types a variable
/// as an object by name (`Wp`: `T.new`, `T.copy`, a function whose value
/// is one), and the history of a field of an untyped one takes another
/// form: refused.
#[test]
fn functions_returning_objects() {
    let p = run(
        "type T\n    float a = 1\n    int b = 2\nmake(x) => T.new(x, 3)\no = make(close)\no.a += 1\nvar p = make(0)\np.a += close\nplot(o.a + o.b + p.a, \"s\")",
        3,
    );
    assert_eq!(values(&p[0]), ["200", "304", "411"]);
    let p = run(
        "acc() =>\n    var q = array.new<float>()\n    q.push(close)\n    q\nz = acc()\nplot(z.size() + nz(z.get(0)), \"s\")",
        3,
    );
    assert_eq!(values(&p[0]), ["99", "100", "101"]);
    let p = run(
        "f(x) =>\n    r = array.new<float>()\n    for i = 0 to 2\n        r.push(x * i)\n    r\nv = f(close)\nw = f(open)\nplot(v.sum() + w.get(1) + array.size(v), \"s\")\nplot(str.tostring(f(1)), \"t\")",
        3,
    );
    assert_eq!(values(&p[0]), ["397", "407", "417"]);
    assert_eq!(values(&p[1]), ["[0, 1, 2]", "[0, 1, 2]", "[0, 1, 2]"]);
    let p = run(
        "type T\n    float a = 1\nmethod bump(T this) =>\n    this.a += 1\n    this.a\nmake(x) =>\n    t = T.new(x)\n    t\no = make(close)\no.a += 1\no.a := o.a * 2\nplot(o.bump() + o.a, \"s\")",
        3,
    );
    assert_eq!(values(&p[0]), ["398", "410", "422"]);
    assert!(refused(
        "type T\n    float a = 1\nmake(x) =>\n    t = T.new(x)\n    t\nvar o = make(close)\nh = o.a[1]\nplot(nz(h), \"s\")"
    )
    .contains("does not type"));
    assert!(refused("m() => map.new<string, float>()\nx = m()\nplot(x.size())").contains("map"));
}

/// T103: a method named like a built-in method (`clear`, `push`, …) on an
/// object is called statically (`$M_clear$overload1`); a collection's call
/// that the transformer could dispatch at run time, a call written as a
/// function and such a method on a built-in type are refused.
#[test]
fn methods_named_like_built_in_methods() {
    let p = run(
        "type S\n    float v = 0\nmethod update(S this, float x) =>\n    this.v += x\n    this.v\nmethod clear(S this) =>\n    this.v := 0\n    0\nmk() =>\n    t = S.new()\n    t\ns = S.new()\nu = mk()\nr = s.update(close) + u.update(1)\nif bar_index % 3 == 0\n    s.clear()\n    u.clear()\nplot(r + s.v + u.v, \"s\")",
        4,
    );
    assert_eq!(values(&p[0]), ["99", "204", "210", "103"]);
    for src in [
        "type S\n    float v = 0\nmethod size(S this) =>\n    this.v\na = str.split(\"a,b\", \",\")\nplot(a.size())",
        "type S\n    float v = 0\nmethod clear(S this) =>\n    this.v := 0\n    0\ns = S.new()\nplot(clear(s))",
        "method push(float x) => x\nplot(close.push())",
        // On an array of objects the transformer calls the user method.
        "type T5\n    float x = 1\ntype T9\n    float y = 2\nmethod last(T5 this, float d = 1.0) =>\n    this.x + d\nvar a = array.new<T9>()\na.push(T9.new())\nplot(a.last().y, \"s\")",
    ] {
        refused(src);
    }
}

/// T103: overloaded methods (`$M_m$overloadN`) are resolved statically by
/// the receiver's type; called as a function, on another type or twice on
/// one type: refused.
#[test]
fn overloaded_methods() {
    let p = run(
        "type A\n    float v = 1\ntype B\n    float w = 10\nmethod grow(A this, float d) =>\n    this.v += d\n    this.v\nmethod grow(B this, float d = 2) =>\n    this.w *= d\n    this.w\nmethod clear(A this) =>\n    this.v := 0\n    0\nmethod clear(B this) =>\n    this.w := 1\n    1\nvar a = A.new()\nvar b = B.new()\nx = a.grow(1) + b.grow()\nif bar_index % 3 == 2\n    a.clear()\n    b.clear()\nplot(x + a.v + b.w, \"s\")",
        4,
    );
    assert_eq!(values(&p[0]), ["44", "86", "85", "6"]);
    for src in [
        "type A\n    float v = 1\ntype B\n    float w = 10\nmethod g(A this) => this.v\nmethod g(B this) => this.w\nplot(g(A.new()))",
        "type A\n    float v = 1\nmethod g(A this) => this.v\nmethod g(A this, float x) => this.v + x\nplot(1)",
    ] {
        refused(src);
    }
}

/// T108: the matrix predicates compare with `!==` (NaN is not 0), `trace`,
/// `median` and `mode` skip NaN, `sort` orders the rows by a column (NaN
/// last, stable, descending the reverse).
#[test]
fn matrix_predicates_and_sort() {
    let p = run(
        "m = matrix.new<float>(3, 3, 0)\nm.set(0, 0, 1)\nm.set(1, 1, 1)\nm.set(2, 2, bar_index % 2 == 0 ? 1 : 0)\nm.set(0, 2, bar_index % 3 == 0 ? 0 : close)\nb = str.tostring(m.is_square()) + str.tostring(m.is_zero()) + str.tostring(m.is_binary()) + str.tostring(m.is_symmetric()) + str.tostring(m.is_antisymmetric()) + str.tostring(m.is_diagonal()) + str.tostring(m.is_antidiagonal()) + str.tostring(m.is_identity()) + str.tostring(m.is_triangular()) + str.tostring(m.is_stochastic())\ne = matrix.new<float>()\nc = str.tostring(e.is_zero()) + str.tostring(e.is_square()) + str.tostring(e.trace()) + str.tostring(e.median()) + str.tostring(e.mode())\nn = matrix.new<float>(2, 3, na)\nn.set(0, 0, 5)\nn.set(1, 2, 3)\nn.set(0, 1, 3)\ns = matrix.new<float>(3, 2, 0)\ns.set(0, 0, close % 7)\ns.set(1, 0, na)\ns.set(2, 0, 2)\ns.set(0, 1, 1)\ns.set(1, 1, 2)\ns.set(2, 1, 3)\ns.sort()\nt = s.copy()\nt.sort(1, order.descending)\nplot(b + \"|\" + c + \"|\" + str.tostring(m.trace()) + \"|\" + str.tostring(n.median()) + \"|\" + str.tostring(n.mode()) + \"|\" + str.tostring(s) + \"|\" + str.tostring(t), \"s\")",
        2,
    );
    assert_eq!(
        values(&p[0]),
        [
            "truefalsetruetruefalsetruefalsetruetruetrue|truefalse0NaNNaN|3|3|3|[0, 1]\n[2, 3]\n[NaN, 2]|[2, 3]\n[NaN, 2]\n[0, 1]",
            "truefalsefalsefalsefalsefalsefalsefalsetruefalse|truefalse0NaNNaN|2|3|3|[2, 3]\n[3, 1]\n[NaN, 2]|[2, 3]\n[NaN, 2]\n[3, 1]"
        ]
    );
}

/// T108: `det` (elimination with partial pivoting), `rank` (pivots above
/// 1e-10), `kron`, `mult` by a matrix, an array (a float array) or a
/// number, `pow` by squaring (a negative power is NaN, an empty matrix's
/// is empty).
#[test]
fn matrix_algebra() {
    let p = run(
        "m = matrix.new<float>(3, 3, 0)\nm.set(0, 0, close % 5 + 1)\nm.set(0, 1, 2)\nm.set(1, 0, 3)\nm.set(1, 1, 4)\nm.set(2, 2, bar_index % 2 == 0 ? 0 : 7)\nm.set(1, 2, 0.5)\ni = matrix.new<int>(2, 2, 1)\ni.set(0, 1, 2)\na = array.from(1.0, 2.0, 3.0)\ne0 = matrix.new<float>()\ne1 = matrix.new<float>(1, 1, 4)\nk = i.kron(i)\np = i.pow(3)\nq = m.pow(2.7)\nr = m.pow(-1)\nx = m.mult(m)\ny = m.mult(a)\nz = m.mult(0.5)\nplot(str.tostring(m.det()) + \"|\" + str.tostring(m.rank()) + \"|\" + str.tostring(k) + \"|\" + str.tostring(p) + \"|\" + str.tostring(q) + \"|\" + str.tostring(r) + \"|\" + str.tostring(x) + \"|\" + str.tostring(y) + \"|\" + str.tostring(z) + \"|\" + str.tostring(i.det()) + str.tostring(e0.det()) + str.tostring(e1.det()) + str.tostring(i.mult(i)) + str.tostring(e0.pow(2)) + str.tostring(m.mult(na)), \"s\")",
        2,
    );
    assert_eq!(
        values(&p[0]),
        [
            "0|2|[1, 2, 2, 4]\n[1, 1, 2, 2]\n[1, 2, 1, 2]\n[1, 1, 1, 1]|[7, 10]\n[5, 7]|[22, 16, 1]\n[24, 22, 2]\n[0, 0, 0]|[NaN, NaN, NaN]\n[NaN, NaN, NaN]\n[NaN, NaN, NaN]|[22, 16, 1]\n[24, 22, 2]\n[0, 0, 0]|[8, 12.5, 0]|[2, 1, 0]\n[1.5, 2, 0.25]\n[0, 0, 0]|-104[3, 4]\n[2, 3][NaN, NaN, NaN]\n[NaN, NaN, NaN]\n[NaN, NaN, NaN]",
            "14|3|[1, 2, 2, 4]\n[1, 1, 2, 2]\n[1, 2, 1, 2]\n[1, 1, 1, 1]|[7, 10]\n[5, 7]|[10, 12, 1]\n[18, 22, 5.5]\n[0, 0, 49]|[NaN, NaN, NaN]\n[NaN, NaN, NaN]\n[NaN, NaN, NaN]|[10, 12, 1]\n[18, 22, 5.5]\n[0, 0, 49]|[6, 12.5, 21]|[1, 1, 0]\n[1.5, 2, 0.25]\n[0, 0, 3.5]|-104[3, 4]\n[2, 3][NaN, NaN, NaN]\n[NaN, NaN, NaN]\n[NaN, NaN, NaN]"
        ]
    );
    assert_eq!(
        run_error(
            "m = matrix.new<float>(2, 3, 1)\nx = m.mult(m)\nplot(x.rows(), \"s\")",
            1
        ),
        "The column count in id1 must match the row or element count in id2."
    );
    assert_eq!(
        run_error("m = matrix.new<float>(2, 3, 1)\nplot(m.det(), \"s\")", 1),
        "matrix.det requires a square matrix."
    );
}

/// T108: `inv` (`pineMatrixInverse`: LU with partial pivoting, NaN when
/// singular, a NaN matrix of its shape when not square).
#[test]
fn matrix_inverse() {
    let p = run(
        "m = matrix.new<float>(3, 3, 0)\nm.set(0, 0, close % 5 + 1)\nm.set(0, 1, 2)\nm.set(1, 0, 3)\nm.set(1, 1, 4)\nm.set(2, 2, bar_index % 2 == 0 ? 0 : 7)\nm.set(1, 2, 0.5)\ni = matrix.new<int>(2, 2, 1)\ni.set(0, 1, 2)\nr = matrix.new<float>(2, 3, 1)\ne0 = matrix.new<float>()\ny = matrix.mult(m, array.from(1.0, 2.0, 3.0))\nplot(str.tostring(m.inv()) + \"|\" + str.tostring(i.inv()) + \"|\" + str.tostring(r.inv()) + \"|\" + str.tostring(e0.inv()) + \"|\" + str.tostring(y.size()), \"s\")",
        2,
    );
    assert_eq!(
        values(&p[0]),
        [
            "[NaN, NaN, NaN]\n[NaN, NaN, NaN]\n[NaN, NaN, NaN]|[-1, 2]\n[1, -1]|[NaN, NaN, NaN]\n[NaN, NaN, NaN]||3",
            "[2.0000000000000004, -1.0000000000000002, 0.07142857142857144]\n[-1.5000000000000004, 1.0000000000000002, -0.07142857142857144]\n[0, 0, 0.14285714285714285]|[-1, 2]\n[1, -1]|[NaN, NaN, NaN]\n[NaN, NaN, NaN]||3"
        ]
    );
}

/// T102: maps of objects (`map.new<string, T>`): a missing key is NaN, a
/// value's field is a plain member, `values()` prints the objects' JSON.
#[test]
fn maps_of_objects() {
    let p = run(
        "type P\n    float x = 1\nvar m = map.new<string, P>()\nif bar_index % 2 == 0\n    m.put(str.tostring(bar_index % 3), P.new(close))\ng = m.get(\"0\")\nh = m.get(\"zz\")\ns = 0.0\nfor [k, v] in m\n    s += v.x\nplot(s + nz(g.x) + m.size(), \"s\")\nvals = m.values()\nplot(str.tostring(vals.size()) + str.tostring(na(h)) + str.tostring(vals), \"t\")\nvar q = map.new<int, P>()\nq.put(bar_index % 2, P.new(open))\nw = q.get(5)\nc = q.copy()\nc.put(9, na)\nplot(c.size() + q.size() + nz(q.get(0).x), \"u\")",
        4,
    );
    assert_eq!(values(&p[0]), ["197", "197", "302", "302"]);
    assert_eq!(values(&p[1])[2], "2true[{\"x\":98}, {\"x\":104}]");
    assert_eq!(values(&p[2]), ["103", "105", "107", "107"]);
    assert!(
        refused("type P\n    float x = 1\nm = map.new<string, P>()\nm.put(\"a\", 1)\nplot(1)")
            .contains("map.put")
    );
}

/// T96: `str.tostring(obj)` (with or without a format) and `str.format`
/// print an object's JSON (`ki.toString`: an object or array field by its
/// own text, undefined fields left out, NaN `null`).
#[test]
fn printing_objects() {
    let p = run(
        "type Q\n    int k = 2\ntype P\n    float x\n    string s\n    bool b\n    Q q\n    array<float> a\no = P.new(na, \"q\\\"uote\", true, Q.new(), array.from(1.5, na))\nP z = na\nplot(str.tostring(o) + \"|\" + str.tostring(z) + \"|\" + str.tostring(P.new()) + \"|\" + str.format(\"{0}\", Q.new()) + str.tostring(Q.new(), \"#.#\"), \"s\")",
        1,
    );
    assert_eq!(
        values(&p[0]),
        ["{\"x\":null,\"s\":\"q\\\"uote\",\"b\":true,\"q\":\"{\\\"k\\\":2}\",\"a\":\"[1.5, NaN]\"}|NaN|{\"x\":null,\"s\":\"\",\"b\":false}|{\"k\":2}{\"k\":2}"]
    );
}

/// T91: a collection field's methods: checked (RE10052 with the line) on
/// an object the transformer types by name, the optional form on `this` in
/// a method or an untyped object (na gives `undefined`).
#[test]
fn collection_fields() {
    let p = run(
        "type S\n    array<float> items\n    map<string, float> m\nmethod add(S this, float v) =>\n    this.items.push(v)\n    if this.items.size() > 3\n        this.items.shift()\n    this.m.put(\"last\", v)\n    this.items.size()\nvar s = S.new(array.new<float>(), map.new<string, float>())\nn = s.add(close)\nx = s.items.get(0) + s.items.sum() + nz(s.m.get(\"last\"))\ny = array.sum(s.items)\nplot(n + x + y, \"s\")",
        4,
    );
    assert_eq!(values(&p[0]), ["393", "599", "811", "820"]);
    assert_eq!(
        run_error(
            "type S\n    array<float> items\ns2 = S.new()\ns2.items.push(1)\nplot(1, \"s\")",
            1
        ),
        "RE10052 · Error on bar 0: Cannot call array methods when id of array is na.（第 6 行）"
    );
    let p = run(
        "type S\n    array<float> items\nmethod n(S this) =>\n    this.items.push(2)\n    this.items.size()\nmk() =>\n    t = S.new()\n    t\nu = mk()\nu.items.push(1)\ns = S.new()\nplot(nz(s.n(), -1) + nz(u.items.size(), -10), \"s\")",
        1,
    );
    assert_eq!(values(&p[0]), ["-11"]);
}

/// T94: `for … in` over a variable's collection field (`$.iter` of the
/// field read, guarded as any); a body naming the object is refused (T51).
#[test]
fn for_in_over_fields() {
    let p = run(
        "type S\n    array<float> items\n    float v = 0\nmethod total(S this) =>\n    t = 0.0\n    for [i, x] in this.items\n        t += x * i\n    t\nvar s = S.new(array.new<float>())\ns.items.push(close)\nif s.items.size() > 3\n    s.items.shift()\na = 0.0\nfor x in s.items\n    a += x\nplot(a + s.total(), \"s\")",
        3,
    );
    assert_eq!(values(&p[0]), ["98", "300", "612"]);
    assert!(refused("type S\n    array<float> items\n    float v = 0\nvar s = S.new(array.from(1.0, 2.0))\nfor x in s.items\n    s.v += x\nplot(s.v, \"s\")").contains("names"));
}

/// T83: a switch statement written directly in an arm of a function's
/// top-level switch keeps its names too (no sandbox error), as the
/// function's top-level switch does; at the script's top level it does not.
#[test]
fn nested_switch_records_in_functions() {
    let nested = "v0 = open\nf() =>\n    switch bar_index % 2\n        0 =>\n            switch bar_index % 3\n                0 =>\n                    close[2]\n                =>\n                    (12 - v0)[2]\n            1\n        =>\n            2\n    1\nplot(f(), \"s\")";
    let p = run(nested, 3);
    assert_eq!(values(&p[0]), ["1", "1", "1"]);
    let top = "v0 = open\nswitch bar_index % 2\n    0 =>\n        switch bar_index % 3\n            0 =>\n                close[2]\n            =>\n                (12 - v0)[2]\n        1\n    =>\n        2\nplot(1, \"s\")";
    match compile(&source(top)) {
        Err(e) => assert!(
            e.to_string().contains("Undeclared identifier \"v0\""),
            "{e}"
        ),
        Ok(_) => panic!("compiled"),
    }
}

/// T66: the history of a `var` set to `undefined` every bar, as an
/// argument: `$.param(undefined, k)` records the value (NaN on the first
/// bar, `undefined` after); `plot.param`/`math.param` read an empty series
/// (NaN).
#[test]
fn history_of_an_undefined_var_as_an_argument() {
    let p = run(
        "var x = if barstate.islast\n    y = open\n    y[4999]\nf(float p, q) =>\n    p + nz(q, 7)\nplot(f(1, x[1]), \"s\")\nplot(x[1], \"t\")\nplot(math.abs(x[1]), \"u\")",
        3,
    );
    assert_eq!(values(&p[0]), ["8", "8", "8"]);
    assert_eq!(values(&p[1]), ["NaN", "NaN", "NaN"]);
    assert_eq!(values(&p[2]), ["NaN", "NaN", "NaN"]);
}

/// T91: a method of a collection a built-in returns (`m.values().size()`)
/// is a plain call: no check, no frame (RE10045 without ` at …`).
#[test]
fn chained_collection_calls() {
    let p = run(
        "var m = map.new<string, float>()\nm.put(\"a\", close)\na = array.from(1.0, 2.0)\nx = m.values().size() + str.split(\"a,b\", \",\").size() + array.from(1.0, close).sum() + a.copy().size()\nmx = matrix.new<float>(2, 2, close)\ny = mx.row(0).sum() + mx.transpose().get(0, 1) + matrix.new<int>(1, 1, 3).rows()\nplot(x + y, \"s\")",
        2,
    );
    assert_eq!(values(&p[0]), ["399", "411"]);
    assert_eq!(
        run_error("a = array.from(1.0, 2.0)\na.copy().set(9, 1)\nplot(1, \"s\")", 1),
        "RE10045 · Error on bar 0: In 'array.set()' function. Index 9 is out of bounds, array size is 2."
    );
    // `hasEffects` does not know the namespace of a chained call: an
    // unused one stays (its error fires), a variable's query goes.
    assert_eq!(
        run_error("x = array.new<float>().first()\nplot(1, \"s\")", 1),
        "RE10108 · Error on bar 0: Cannot call `first()` if array is empty."
    );
    assert_eq!(
        values(&run("a = array.new<float>()\nx = a.first()\nplot(1, \"s\")", 1)[0]),
        ["1"]
    );
}

/// T96: an object prints the fields of its definition (those with a value
/// when it was made); a field assigned later shows only in a copy
/// (`copy()` passes the own properties on).
#[test]
fn printing_assigned_fields() {
    let p = run(
        "type T5\n    color f6\n    color f9\n    float x\no = T5.new(f6 = color.blue)\no.f9 := color.red\nc = o.copy()\nd = T5.new()\nd.x := 1\nplot(str.tostring(o) + \"|\" + str.tostring(c) + \"|\" + str.tostring(d) + \"|\" + str.tostring(d.copy()), \"s\")",
        1,
    );
    assert_eq!(
        values(&p[0]),
        ["{\"f6\":\"#2962FFFF\",\"x\":null}|{\"f6\":\"#2962FFFF\",\"f9\":\"#F23645FF\",\"x\":null}|{\"x\":1}|{\"x\":1}"]
    );
}

/// T84: in the arguments of `T.new(...)` in a function's own `return`, the
/// history of a parameter or a price series is `$.get($.get(x, 0), k)`:
/// the current value; a global's (captured) and a local's keep theirs.
#[test]
fn returned_new_reads_current_values() {
    let p = run(
        "g = close * 2\ntype T\n    float a\n    float b\n    float c\n    float d\nmk(x) =>\n    y = x + 1\n    T.new(a = x[1], b = close[1], c = g[1], d = y[1])\no = mk(open)\nplot(o.a, \"a\")\nplot(o.b, \"b\")\nplot(o.c, \"c\")\nplot(o.d, \"d\")",
        3,
    );
    assert_eq!(values(&p[0]), ["100", "101", "102"]);
    assert_eq!(values(&p[1]), ["98", "101", "104"]);
    assert_eq!(values(&p[2]), ["NaN", "196", "202"]);
    assert_eq!(values(&p[3]), ["NaN", "101", "102"]);
}

/// T72: `time[i]` with a computed offset in a `param` record's expression
/// is the sandbox's `Undeclared identifier`, but not in a `?:` branch there.
#[test]
fn time_history_in_a_lazy_argument_operand() {
    let ok = "v1 = 7\nv0 = close\nf(a, b, c) => 1\nx = f(1, 2, v0 != 2.5 ? time[math.abs(v1) % 6] : 1)\nplot(x, \"s\")";
    assert_eq!(values(&run(ok, 2)[0]), ["1", "1"]);
    let bad = "v1 = 7\nf(a, b, c) => 1\nx = f(1, 2, time[math.abs(v1) % 6] + 1)\nplot(x, \"s\")";
    match compile(&source(bad)) {
        Err(e) => assert!(
            e.to_string().contains("Undeclared identifier \"v1\""),
            "{e}"
        ),
        Ok(_) => panic!("compiled"),
    }
}

/// T84: a global passed as is to a call in a lazy operand of a function's
/// own `return` is captured (`$.param($stock_history_0, $.get(undefined,
/// 0))`), not inside a hoisted record's expression (`color.param(c ?
/// g(1, a) : x)` keeps `a`).
#[test]
fn global_capture_in_returned_lazy_operands() {
    let captures = |body: &str| {
        let program = compile(&source(body)).unwrap_or_else(|e| panic!("{e}"));
        program
            .functions
            .iter()
            .map(|f| f.captures.len())
            .sum::<usize>()
    };
    assert_eq!(
        captures("v0 = close * 2\nf(x) => x + 1\nh(p) => p > 1 ? f(v0) : 0\nplot(h(close), \"s\")"),
        1
    );
    assert_eq!(
        captures("var a = array.from(1.5, 2.5)\ng(x, y) => #FF0000\nf(p) => color.from_gradient(0.1, 10, open, #00FF00, (p ? g(1, a) : #FF0000))\nplot(close, \"s\", color = f(close > 0))"),
        0
    );
}

/// T60: a collection method's argument that reads a history, inline in a
/// loop or switch value, names the IIFE's locals as `$.get($.let.t, 0)`:
/// `undefined` (`indexof(NaN)` is -1); in a statement loop they are read.
#[test]
fn iife_locals_in_history_reading_method_arguments() {
    let p = run(
        "arr6 = array.from(0, 1, 2, 3)\nv1 = 7\ns = 0.0\nfor i = 0 to 3\n    s += arr6.indexof(i % (10 * v1[1]))\na = for i13 = 0 to 2\n    arr6.indexof(i13 % (10 * v1[1]))\nb = for i13 = 0 to 2\n    arr6.indexof(i13)\nplot(s, \"s\")\nplot(a, \"a\")\nplot(b, \"b\")",
        2,
    );
    assert_eq!(values(&p[0]), ["-4", "6"]);
    assert_eq!(values(&p[1]), ["-1", "-1"]);
    assert_eq!(values(&p[2]), ["2", "2"]);
}

/// T83: a switch statement inside an IIFE (a loop value, a tuple-valued
/// `if`) keeps its names too; in a declaration-form `if` value it does not.
#[test]
fn switch_records_inside_iifes() {
    let record = "    switch bar_index % 3\n        0 =>\n            close[2]\n        =>\n            (12 - v0)[2]\n";
    let tuple = format!("v0 = open\n[a, b] = if bar_index > 0\n{record}    [1, 2]\nelse\n    [2, 3]\nplot(a + b, \"s\")");
    assert_eq!(values(&run(&tuple, 2)[0]), ["5", "3"]);
    let loop_value = format!("v0 = open\nx = for i = 0 to 1\n{record}    i\nplot(x, \"s\")");
    assert_eq!(values(&run(&loop_value, 2)[0]), ["1", "1"]);
    let declaration =
        format!("v0 = open\nx = if bar_index > 0\n{record}    1\nelse\n    2\nplot(x, \"s\")");
    match compile(&source(&declaration)) {
        Err(e) => assert!(
            e.to_string().contains("Undeclared identifier \"v0\""),
            "{e}"
        ),
        Ok(_) => panic!("compiled"),
    }
}

/// The `str.param`/`color.param` records of a namespace call run in the
/// arguments' order: an argument calling a user function runs before a
/// later argument's hoisted calls (large comparison `seed 5` script 811).
#[test]
fn plain_records_keep_the_arguments_order() {
    let p = run(
        "var a = array.new<float>()\nf() =>\n    a.push(1)\n    a.size()\nx = str.format(\"{0}|{1}\", (close > 0 ? f() : 0), str.tostring(a.size()))\nplot(x, \"s\")",
        2,
    );
    assert_eq!(values(&p[0]), ["1|1", "2|2"]);
}

/// §4 T112: `stockValidatePineStrings` walks the whole tree after the type
/// checks: a negative literal `repeat` (positional or named) in a function
/// that is never called, a method, or a field default is CE10039 (phase-5
/// fuzzer `seed 55` script 18).
#[test]
fn negative_repeat_anywhere_in_the_tree() {
    const CE10039: &str = "The \"str.repeat()\" function cannot have a negative \"repeat\" value. Use a positive value in the function call. (CE10039)";
    for body in [
        "f(x) => str.repeat(\"a\", -1, \" \")\nplot(close)",
        "type T\n    string s\nmk(x) => T.new(str.repeat(\"a\", -1, \" \"))\nplot(close)",
        "f() => str.repeat(\"a\", repeat = -2)\nplot(close)",
        "type T\n    string s = str.repeat(\"a\", -3)\nplot(close)",
        "x = close > 0 ? \"\" : str.repeat(\"a\", -(1))\nplot(close)",
    ] {
        match compile(&source(body)) {
            Err(CompileError::TypeError(m)) => assert_eq!(m, CE10039, "{body}"),
            Err(e) if e.is_unsupported() => {}
            other => panic!("{body}: {other:?}"),
        }
    }
    // `-0` and a computed count are no error at compile time.
    for body in [
        "f() => str.repeat(\"a\", -0)\nplot(close)",
        "f(n) => str.repeat(\"a\", n - 2)\nplot(close)",
    ] {
        assert!(compile(&source(body)).is_ok(), "{body}");
    }
}

/// §4 T105: `array.mode` counts in a JavaScript `Map`, whose key `-0` is
/// `+0`: the mode of `[-0, 0]` is `+0` (phase-5 fuzzer `seed 302` script
/// 69).
#[test]
fn array_mode_of_negative_zero() {
    let p = run(
        "a = array.from(-0.0, 0.0, 1.0)\nplot(1 / a.mode(), \"m\")",
        1,
    );
    assert_eq!(values(&p[0]), ["Infinity"]);
}
