// SPDX-License-Identifier: AGPL-3.0-only

//! The program the VM runs (DESIGN.md §2.4): fully resolved, with the
//! evaluation schedule of the generated JavaScript explicit. Each statement
//! has a prelude of hoisted steps (`const temp_N = ns.f(...)`, `const pN =
//! $.param(...)`), run in order before the statement; calls inside lazy
//! operands stay in the expression tree. Blocks of statements (`if`, loops)
//! and the JavaScript IIFEs of switches, if-expressions with statements and
//! loops used as values are statements and expressions of their own.

use std::fmt::{self, Write as _};
use std::rc::Rc;

use crate::bars::{BarState, BuiltinSeries};
use crate::interp::BuiltinFn;
use crate::ops::{BinOp, UnOp};
use crate::value::Value;

/// A series store: a variable's slot, a record, a tuple slot.
pub type SlotId = u32;
pub type TempId = u32;
/// A JavaScript local (`let` in an IIFE, a loop counter, a switch
/// discriminant, a loop's `__result`).
pub type LocalId = u32;
pub type SiteId = u32;
/// A user function (one specialisation of a declaration, DESIGN.md §1.11.3).
pub type FuncId = u32;

/// The largest offset `$.stockHistoryOffset` lets through for a variable or
/// a record (§1.4): the history a dynamic offset needs.
pub const DYNAMIC_HISTORY: u32 = 5000;

/// A compiled script.
#[derive(Debug, Default, Clone)]
pub struct Program {
    pub main: Body,
    /// Series stores: variables (`$.let.glb1_x`, `$.var.if2_c`), records
    /// (`$.params.pN`), tuple slots, in creation order.
    pub slots: Vec<SlotInfo>,
    /// Built-in call sites, in source order.
    pub sites: Vec<CallSite>,
    /// Number of hoisted temporaries.
    pub temps: u32,
    /// Number of JavaScript locals.
    pub locals: u32,
    /// What the generated JavaScript calls each local, and each parameter
    /// (`$argument_k` here): parts of the engine tell names apart, not
    /// variables. Empty: a local only the Rust program has.
    pub local_names: Vec<Rc<str>>,
    pub parameter_names: Vec<(SlotId, Rc<str>)>,
    /// The script's declaration (`indicator(...)`), folded.
    pub decl: Declaration,
    /// The names of the market's values the script reads ([`Expr::Env`]).
    pub env: Vec<Rc<str>>,
    /// The script reads the calendar of the bars.
    pub calendar: bool,
    /// `indicator()` is called: without it the run has no model (the
    /// host's `'腳本沒有輸出'`, M2 phase 7).
    pub declared: bool,
    /// User functions (DESIGN.md §1.6, §2.5): their bodies run in the frame
    /// of the call path.
    pub functions: Vec<Function>,
    /// Number of written user-function calls (`_fnN`): a call path is the
    /// caller's path and the call's number.
    pub calls: u32,
    /// The global variables that marked functions which could not be compiled,
    /// and that nothing calls, may read ([`Function::marked`]).
    pub unseen: Vec<SlotId>,
    /// User-defined types (`type T`), in declaration order.
    pub types: Vec<UdtInfo>,
    /// The states of the stateful built-in sites of the script body
    /// (`context.taState["_taN"]`, DESIGN.md §2.7), and of the built-in
    /// variables every path shares (`ta.obv`, §4 T27).
    pub ta_states: u32,
    /// The sites of `request.security()` (M3, `DESIGN-M3.md` §M8.1), by
    /// [`Expr::Request`]'s index. A slice has those it makes itself, with what
    /// they run there (§M5.1).
    pub requests: Vec<RequestSite>,
    /// Of a slice with an [`Expr::Skipped`]: the same with every call in it,
    /// for bars whose last is still forming.
    pub forming: Option<Box<Program>>,
    /// It ends before its first bar: a request of Heikin Ashi within settings
    /// stands where the compiler knows it.
    pub nested_heikin_ashi: bool,
    /// It asks for data (`request.financial()` and its like): the JavaScript
    /// engine's passes are kept to, so that both ask for the same.
    pub data: bool,
    /// `dynamic_requests = false`: a request's symbol and timeframe are those
    /// the chart gives it, wherever it is made (§M15).
    pub fixed_requests: bool,
}

/// One written `request.security()` call.
#[derive(Debug, Default, Clone)]
pub struct RequestSite {
    /// `barmerge.gaps_on`, `barmerge.lookahead_on`, and below
    /// `ignore_invalid_*`: as written; computed ones are the call's
    /// ([`RequestOption`]).
    pub gaps: bool,
    pub lookahead: bool,
    /// `ignore_invalid_symbol = true`: an unknown symbol (status 404) is na.
    pub ignore_invalid: bool,
    /// `request.security_lower_tf()`: every value within the bar.
    pub intrabars: Option<Intrabars>,
    /// The number of values of a tuple; `None`: one value.
    pub width: Option<usize>,
    /// What the limit of 40 requests counts the site as: the shape of an
    /// operand of candles and literals. `None`: the site itself, once per
    /// call path that reaches it (§M5.4).
    pub quota: Option<Rc<str>>,
    /// The operand writes a collection: it runs on the chart's bars and in
    /// every slice too, as an ordinary part of the program.
    pub everywhere: bool,
    /// In a function of a library: made within a request of the chart's own bars
    /// it reads the chart's (`calc_bars_count` does not end it).
    pub imported: bool,
    /// Made in the condition of a `while`, at every test.
    pub tested: bool,
    /// The operand is an object or a collection, or the request gives arrays:
    /// the call site of what it gives where it is not made (`request.unmade`,
    /// §M14; `request.intrabar`, §M15).
    pub object: Option<u32>,
    /// The operand, or an element of it, is an object or a collection, and the
    /// script writes into one like it.
    pub objects: Option<Held>,
    /// The operand is an object with a field named like an argument.
    pub named_field: bool,
    /// The written call (the JavaScript engine's `pN`), a function lowered for
    /// two signatures of argument types counting once: the limit of 40 counts
    /// by it.
    pub id: u32,
    /// Where the call is written, and in which compiled body of a function
    /// (`name$typeN`). A function lowered for two signatures of argument
    /// types has two sites of one written call.
    /// (`file`: 0 the script, else the library.)
    pub file: u16,
    pub line: u32,
    pub column: i32,
    pub instance: u32,
    pub plan: Plan,
    /// What the JavaScript engine compiles for the site, before a program is
    /// made for each call path of it and before the calls that cannot fail
    /// go: only for the comparison with it (L3), by the kind of plan.
    pub slices: Vec<(SliceKind, Program)>,
    /// Kept with those.
    pub place: RequestPlace,
    /// Nothing reads what it gives: the plan and `direct` are what can fail or
    /// ask for data of what a request runs, often nothing.
    pub unread: bool,
    /// An operand of candles and literals alone, without the script around
    /// it: what a request of the chart's own bars gives
    /// (`stockStatelessRequest`, §M1.3 step 6). Columns need none.
    pub direct: Option<Rc<Program>>,
    /// Of `request.security_lower_tf()` of candles: what runs on the last bars
    /// of the caller's own (`calc_bars_count`), the only ones the JavaScript
    /// engine runs the script for.
    pub limited: Option<Plan>,
}

/// An argument of a request besides its symbol, timeframe and operand.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestOption {
    /// `calc_bars_count`.
    Count,
    Gaps,
    Lookahead,
    /// `ignore_invalid_symbol`, `ignore_invalid_timeframe`.
    IgnoreSymbol,
    IgnoreTimeframe,
    Currency,
}

/// The requests of data: one number a bar, from a dataset of dated values and
/// without a script of their own (`pine-request/src/data.rs`); and
/// `request.footprint()`, an object of the bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DataKind {
    Financial,
    Dividends,
    Earnings,
    Splits,
    Economic,
    CurrencyRate,
    Quandl,
    Footprint,
}

impl DataKind {
    pub const ALL: [DataKind; 8] = [
        DataKind::Financial,
        DataKind::Dividends,
        DataKind::Earnings,
        DataKind::Splits,
        DataKind::Economic,
        DataKind::CurrencyRate,
        DataKind::Quandl,
        DataKind::Footprint,
    ];

    /// The member of `request`, which is also what the host is asked for.
    pub fn name(self) -> &'static str {
        match self {
            DataKind::Financial => "financial",
            DataKind::Dividends => "dividends",
            DataKind::Earnings => "earnings",
            DataKind::Splits => "splits",
            DataKind::Economic => "economic",
            DataKind::CurrencyRate => "currency_rate",
            DataKind::Quandl => "quandl",
            DataKind::Footprint => "footprint",
        }
    }

    /// The parameters in their order (`SECURITY_SIGNATURES` of the bundle).
    pub fn parameters(self) -> &'static [&'static str] {
        match self {
            DataKind::Financial => &[
                "symbol",
                "financial_id",
                "period",
                "gaps",
                "ignore_invalid_symbol",
                "currency",
            ],
            DataKind::Dividends | DataKind::Earnings => &[
                "ticker",
                "field",
                "gaps",
                "lookahead",
                "ignore_invalid_symbol",
                "currency",
            ],
            DataKind::Splits => &[
                "ticker",
                "field",
                "gaps",
                "lookahead",
                "ignore_invalid_symbol",
            ],
            DataKind::Economic => &["country_code", "field", "gaps", "ignore_invalid_symbol"],
            DataKind::CurrencyRate => &["from", "to", "ignore_invalid_currency"],
            DataKind::Quandl => &["ticker", "gaps", "index", "ignore_invalid_symbol"],
            DataKind::Footprint => &["ticks_per_row", "va_percent", "imbalance_percent"],
        }
    }
}

/// What a requested value may be made of: the types of its objects, and whether
/// a collection is among them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Held {
    pub types: Vec<u32>,
    pub collections: bool,
}

/// What only `request.security_lower_tf()` has.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Intrabars {
    /// By slot: the array is one of ints (`intColumns`).
    pub ints: Rc<[bool]>,
    /// `ignore_invalid_timeframe = true`: na for one that is not lower.
    pub ignore_timeframe: bool,
    /// The JavaScript engine knows how many values the operand has before it is
    /// evaluated.
    pub hinted: bool,
}

/// The written calls of a call path, and what runs for a request on it.
pub type PathProgram = (Box<[u32]>, Rc<Program>);

/// Where a request stands among the others: only for the comparison of the
/// slices (L3).
#[derive(Debug, Clone, Default)]
pub struct RequestPlace {
    /// The sites in whose operand it is written, the outermost first.
    pub within: Vec<u32>,
    /// The sites whose operand the first of its call paths goes through.
    pub through: Vec<u32>,
    /// The calls of that path by where they are written, from the request
    /// outwards.
    pub way: Vec<usize>,
}

/// What the JavaScript engine runs on the requested bars, but for candle
/// columns (`DESIGN-M3.md` §M1.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SliceKind {
    /// The statements that lead to the request.
    Slice,
    /// The operand alone, with the functions it calls: evaluated on every
    /// requested bar, whatever stands around the request.
    Projected,
    /// The function whose tuple the operand takes apart, alone.
    Time,
}

/// What runs on the requested bars.
#[derive(Debug, Default, Clone)]
pub enum Plan {
    /// Not made yet (`pine-sema/src/slices.rs`).
    #[default]
    Pending,
    /// Candles and fields of the symbol: no script.
    Columns(Vec<PriceColumn>),
    /// A program with a [`Step::Capture`], whatever call path reaches the
    /// site.
    Run(Rc<Program>),
    /// A site in a function: a program for each chain of calls that leads
    /// to it. Only that chain captures; the operand does not run on the
    /// others.
    Paths(Rc<Vec<PathProgram>>),
}

/// A value read without a script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PriceColumn {
    /// A candle column, a literal number of bars back.
    Price(BuiltinSeries, u32),
    /// `syminfo.tickerid`, ... of the requested symbol.
    Symbol(Rc<str>),
}

/// A user-defined type (`Type(fields)` of the bundle).
#[derive(Debug, Clone)]
pub struct UdtInfo {
    pub name: Rc<str>,
    pub names: Rc<[Rc<str>]>,
    pub fields: Vec<UdtField>,
}

#[derive(Debug, Clone)]
pub struct UdtField {
    pub kind: FieldKind,
    /// The default (a constant), `None` without one.
    pub default: Option<Value>,
    /// Declared `varip`: a calculation on a fill leaves it as it is.
    pub varip: bool,
}

/// How `T.new` completes a field (`Type.new`): a string field's na is
/// `""`, a number field without value NaN, a v6 bool field's na `false`;
/// any other field keeps `undefined`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldKind {
    Num,
    Str,
    Bool,
    Other,
}

/// A user function: `function f(x) { const $$ = $.peekCtx(); ... }`
/// (DESIGN.md §1.6). Its slots live in the frame of each call path.
#[derive(Debug, Default, Clone)]
pub struct Function {
    /// The Pine name, for dumps.
    pub name: String,
    /// The frame's slots in frame order (a slot's `SlotInfo::index`).
    pub slots: Vec<SlotId>,
    /// `$argument_k` of each parameter (`$.stockFunctionParameter($$, k, x)`).
    pub params: Vec<SlotId>,
    /// The outer values captured at entry for their history
    /// (`stockScopeFunctionHistory`, `web/pine-execution-build.ts:813-861`),
    /// bound before the parameters.
    pub captures: Vec<(SlotId, Capture)>,
    pub body: Body,
    /// The states of the stateful built-in sites of the body, one set per
    /// call path (`$$.id + "_taN"`).
    pub ta_states: u32,
    /// Where it is declared (line, column; in a script with libraries which of
    /// the statements it is), and which of its compiled bodies it is
    /// (`name$typeN`).
    pub written: (u32, i32, u32),
    /// The types of the arguments it is compiled for (`"int,float"`, and
    /// what else its code depends on).
    pub signature: String,
    /// The text sets a property of it (`f.__pineParamTypes__ = {…}` where a
    /// parameter has a type, `$M_f.__pineMethod__ = true`): what it reads is
    /// needed though nothing calls it (DESIGN.md §4 T174).
    pub marked: bool,
}

/// What a function captures at entry (§4 T26).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Capture {
    /// `$.data.bar_index` (`$argument_bar_index`).
    BarIndex,
    /// A global variable (`$argument_let.glb1_x`).
    Global(SlotId),
    /// A flag of the session, of [`Program::env`]
    /// (`$argument_session.ismarket`).
    Flag(u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlotKind {
    /// `$.let.x`
    Let,
    /// `$.var.x` (`var`, and `varip` in static mode)
    Var,
    /// `$.params.pN`
    Record,
}

#[derive(Debug, Clone)]
pub struct SlotInfo {
    /// PineTS's storage name (`glb1_x`, `if2_t`, `p3`), for dumps.
    pub name: String,
    pub kind: SlotKind,
    /// The largest offset a read of this store uses (DESIGN.md §2.6): the
    /// store keeps `history + 1` values.
    pub history: u32,
    /// The user function whose frame holds the slot (`None`: the script's
    /// own `$.let`/`$.var`/`$.params`).
    pub func: Option<FuncId>,
    /// The slot's index in that function's frame.
    pub index: u32,
    /// Declared `varip`: a calculation on a fill leaves it as it is.
    pub varip: bool,
}

/// A written call of a built-in: what the generated JavaScript passes
/// besides the values (the plot's `__callsiteId`, the bound parameter
/// names).
#[derive(Debug, Clone)]
pub struct CallSite {
    /// The built-in's Pine name (`math.max`, `plot`).
    pub name: Rc<str>,
    /// The call-site id the JavaScript engine gives it (`"#0"` for plots).
    pub id: Rc<str>,
    /// For each argument value, the parameter it binds (positional
    /// arguments resolved by the compiler).
    pub params: Vec<&'static str>,
    pub line: u32,
    /// The source frame (`"#main():12"`, `"f():4"`) the transformer appends
    /// to the framed built-ins (`stockFramedBuiltin`,
    /// `web/pine-execution-build.ts:762-765`): their errors name it.
    pub frame: Option<Rc<str>>,
}

/// The value of a setting or an input, as the host sees it.
#[derive(Debug, Clone, PartialEq)]
pub enum Setting {
    Undef,
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    List(Vec<Setting>),
}

/// An entry of the settings dialog (`ple` of the bundle).
#[derive(Debug, Clone, PartialEq)]
pub struct InputMeta {
    pub key: String,
    pub title: String,
    pub kind: &'static str,
    pub defval: Setting,
    /// `pineActiveId`, `pineActive`.
    pub active: Option<(String, bool)>,
    pub display: Option<&'static str>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
    pub options: Option<Vec<String>>,
    pub group: Option<String>,
    pub inline: Option<String>,
    pub tooltip: Option<String>,
}

/// `indicator(...)`: what the run records of it, and what the host reads
/// from the script's text before it runs.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Declaration {
    /// The arguments at run time (`context.indicator`).
    pub title: Option<String>,
    pub shorttitle: Option<String>,
    pub overlay: Option<bool>,
    /// `format.*`'s value (`"price"`, ...).
    pub format: Option<String>,
    /// `max_labels_count`, `max_lines_count`, `max_boxes_count`,
    /// `max_polylines_count`: whatever number they are given.
    pub max_drawings: [Option<f64>; 4],
    /// The settings as their scan reads them (`_sourcePropArgs`).
    pub settings: Vec<(String, Setting)>,
    /// The title written in the call (`meta.title`).
    pub written_title: Option<String>,
    /// The text has `overlay = true` somewhere.
    pub written_overlay: bool,
    /// The inputs, those of `calc_bars_count` and `timeframe` included.
    pub inputs: Vec<InputMeta>,
    /// `chart.left_visible_bar_time` and the like in the text.
    pub visible_range: bool,
    /// It is a `strategy()`.
    pub strategy: bool,
}

impl Declaration {
    pub fn setting(&self, name: &str) -> Option<&Setting> {
        self.settings
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v)
    }
}

#[derive(Debug, Clone, Default)]
pub struct Body {
    pub stmts: Vec<Stmt>,
}

#[derive(Debug, Clone)]
pub struct Stmt {
    pub prelude: Vec<Step>,
    pub kind: StmtKind,
    pub line: u32,
}

/// A hoisted step (DESIGN.md §1.5 rules 1 and 5).
#[derive(Debug, Clone)]
pub enum Step {
    /// `const temp_N = <call>`.
    Temp { id: TempId, expr: Expr },
    /// `const pN = $.param(<expr>, undefined, 'pN', true)`: the value is
    /// written into the record `slot`, whatever it is (`any`,
    /// `recordHistory`: the history of an expression, DESIGN.md §4 T167).
    /// Without the flag (the history of an object's field) a string, an
    /// object or `null` passes through as the parameter itself (`temp`
    /// keeps what `$.param` returned).
    Record {
        slot: SlotId,
        temp: TempId,
        expr: Expr,
        any: bool,
    },
    /// The operand of a request where the JavaScript engine evaluates it
    /// (`const pN = $.stockRequestEvaluation('pN', …) ? request.param(…) :
    /// [NaN, 'pN']`). Only between the lowering and `pine-sema/src/slices.rs`,
    /// which takes it out of the chart's program and turns it into the
    /// slice's capture.
    Operand(Box<Operand>),
    /// `request.param(value)` of the request a slice is made for: the
    /// requested value of this bar.
    Capture { expr: Expr },
}

/// A request's operand: the statements hoisted out of it, and its value.
#[derive(Debug, Clone)]
pub struct Operand {
    /// The index in [`Program::requests`].
    pub site: u32,
    /// The temporary that would hold the value.
    pub temp: TempId,
    pub steps: Vec<Step>,
    pub value: Expr,
    /// Candles and literals only (`statelessOnChart`): evaluated wherever
    /// the statement runs.
    pub stateless: bool,
    /// The value names nothing but literals, built-ins and functions called
    /// without arguments of their own statement (`independent` of
    /// `projectPineRequestCapture`): it may run without what stands around
    /// the request. `None`: not worked out.
    pub closed: Option<bool>,
}

#[derive(Debug, Clone)]
pub enum StmtKind {
    /// `$.let.x = $.init($.let.x, value)`
    Init {
        slot: SlotId,
        value: Expr,
    },
    /// `$.var.x = $.initVar($.var.x, value)`: the value is evaluated on
    /// every execution, stored on the first.
    InitVar {
        slot: SlotId,
        value: Expr,
    },
    /// `$.var.x = $.stockInitializedLoop($.var.x) || $.stockInitLoopResult(
    /// $.var.x, <loop>, varip)`: the loop runs until it yields a value. The
    /// loop expression returns a one-element tuple holding the value, or
    /// `undefined` when no iteration reached the tail.
    InitVarLoop {
        slot: SlotId,
        value: Expr,
    },
    /// `$.var.x = $.initVar($.var.x, temp)` where `temp` is a factory
    /// call wrapped in a thunk (`const temp = () => label.new(...)`,
    /// PineTS `FACTORY_METHODS`): the value is evaluated on the first
    /// execution only (DESIGN.md §4 T21).
    InitVarThunk {
        slot: SlotId,
        value: Expr,
    },
    /// `$.set($.let.x, value)` (`:=` and compound assignments)
    Set {
        slot: SlotId,
        value: Expr,
    },
    /// `obj.f = value` / `obj.f op= value`, guarded
    /// (`$.stockObjectReceiver(obj, "T.f").f = value`) where the type
    /// checker knows the object's type. The object is evaluated (and
    /// checked) before the value.
    SetField {
        object: Expr,
        udt: u32,
        field: u32,
        value: Expr,
        guard: bool,
        /// The compound operator (`+=` is string-checked).
        op: Option<BinOp>,
        /// Where the assignment is a value (`return obj.f = value`): the local
        /// that takes it.
        into: Option<LocalId>,
    },
    /// A JavaScript local's `let x = value` or `x = value`.
    SetLocal {
        local: LocalId,
        value: Expr,
    },
    /// `$.var.x = undefined`.
    Destroy {
        slot: SlotId,
    },
    /// An expression evaluated for its effect.
    Expr(Expr),
    If {
        test: Expr,
        then: Body,
        otherwise: Option<Body>,
    },
    For(Box<ForLoop>),
    /// `for (const x of $.iter(id))` / `for (const [i, x] of $.entries(id))`.
    ForIn(Box<ForInLoop>),
    While {
        test: Expr,
        body: Body,
    },
    Break,
    Continue,
    /// `return value` of an IIFE.
    Return(Expr),
}

/// `for (let i = from, [__for_read = () => to,] __for_up = i <= to, [__for_step
/// = $.stockLoopStep(step)]; up ? i <= to : i >= to; up ? i += step : i -= step)`
/// (`web/pine-execution-build.ts:450-466`), with the 500 ms guard.
#[derive(Debug, Clone)]
pub struct ForLoop {
    pub counter: LocalId,
    pub from: Expr,
    /// Evaluated for the direction and again before every test.
    pub to: Expr,
    pub step: Option<Expr>,
    /// Of `from`, `to` and `step`: the text writes the bound like any other
    /// expression, since it calls a function of the script or makes a request
    /// (DESIGN.md §4 T173); else `int(x)` in it is `$.get(int, 0)(x)` (T85).
    pub ordinary: [bool; 3],
    /// The counter as the header reads it (`i <= …; i++`): what stands in the
    /// loop depends on it by name (DESIGN-M3.md R51). Never evaluated.
    pub read: Expr,
    pub body: Body,
}

/// `for x in id` / `for [i, x] in id` over an array, live (elements
/// appended during the loop are visited): `$.iter(na)` is not iterable (a
/// TypeError), `$.entries(na)` iterates nothing.
#[derive(Debug, Clone)]
pub struct ForInLoop {
    pub iterable: Expr,
    pub index: Option<LocalId>,
    pub value: LocalId,
    /// The `[i, x]` form (`$.entries`).
    pub entries: bool,
    pub body: Body,
}

/// An argument of a stateful built-in: `ta.param(source, offset, 'pN')`
/// (`AG` in the bundle, `crate::ta`).
#[derive(Debug, Clone)]
pub struct TaArg {
    pub source: TaSource,
    /// The literal history offset written (`ta.param(close, 1)` for
    /// `close[1]`).
    pub offset: f64,
    /// A computed one instead (`close[i]`): `$.stockHistoryOffset(...)`
    /// hoisted apart, its value passed as is (a na offset is the series
    /// itself, a fraction a view truncated by `get`).
    pub dynamic: Option<Offset>,
    /// The history the built-in may read of the source's store
    /// ([`SlotInfo::history`]).
    pub need: u32,
}

#[derive(Debug, Clone)]
pub enum TaSource {
    /// A built-in price series (`close`).
    Series(BuiltinSeries),
    /// A variable's or a parameter's series.
    Slot(SlotId),
    /// Any other value, recorded in its `$.params` record.
    Record { slot: SlotId, value: Box<Expr> },
    /// A plain value (`fixnan`'s `$.param` argument, already a value).
    Value(Box<Expr>),
}

/// A history offset (`x[n]`, §4 T18).
#[derive(Debug, Clone)]
pub enum Offset {
    /// A literal within the limit (already truncated).
    Const(f64),
    /// `$.stockHistoryOffset(value, limit, "#main():line")`: RE10007/RE10008
    /// when the value is negative or above the limit; `frame` is the source
    /// frame (`"f():4"`) the error names.
    Checked {
        value: Box<Expr>,
        limit: u32,
        frame: Rc<str>,
    },
}

#[derive(Debug, Clone)]
pub enum Expr {
    Const(Value),
    /// A constant of a namespace, read in place: `math.pi()`, `color.red()`
    /// (`called`), `dayofweek.monday`. What may run without the statements
    /// around it depends on how it is written (`pine-sema/src/slices.rs`).
    Named {
        value: Value,
        called: bool,
    },
    /// A hoisted temporary of this statement's prelude.
    Temp(TempId),
    /// A JavaScript local.
    Local(LocalId),
    /// `$.get($.let.x, offset)`
    Read {
        slot: SlotId,
        offset: Offset,
    },
    /// `$.get(close, offset)`, `bar_index`, `time`, ...
    Series {
        series: BuiltinSeries,
        offset: Offset,
    },
    /// `$.get(pN, offset)` of the record a `Step::Record` took (`temp` holds
    /// what `$.param` returned).
    RecordRead {
        slot: SlotId,
        temp: TempId,
        offset: Offset,
    },
    /// `$.param(value, offset, 'pN')` (or `math.param`) of a value that is not
    /// a series, in place: a scalar is written into the record `slot`, then
    /// read `offset` back; a string or `null` is itself. `typed`: a
    /// boolean value makes the record's `beforeStart` `false` (`$.param`'s
    /// `typedSeries`, not `math.param`'s).
    Record {
        slot: SlotId,
        value: Box<Expr>,
        offset: Offset,
        typed: bool,
    },
    /// `barstate.*`
    BarState(BarState),
    /// What is left of a tuple declaration whose value is gone but whose block
    /// stays: the transformer leaves the declaration as written in the tree, the
    /// request in it too (R56). `undefined`; the compiler alone looks at it.
    Leftover,
    /// A value the market or the chart decides (`syminfo.ticker`,
    /// `timeframe.period`, `session.isfirstbar`): `Program::env`.
    Env(u32),
    Unary {
        op: UnOp,
        arg: Box<Expr>,
    },
    /// `+` results go through the string length check.
    Binary {
        op: BinOp,
        left: Box<Expr>,
        right: Box<Expr>,
    },
    /// A JavaScript relational operator as written (`<`, `<=`, `>`, `>=`),
    /// without the engine's tolerance: loop headers and `while` conditions
    /// (§4 T3).
    Native {
        op: BinOp,
        left: Box<Expr>,
        right: Box<Expr>,
    },
    /// `a === b`: a switch arm against its discriminant.
    StrictEq {
        left: Box<Expr>,
        right: Box<Expr>,
    },
    /// `&&` / `||`: JavaScript values, the right operand lazy (§4 T6).
    Logical {
        and: bool,
        left: Box<Expr>,
        right: Box<Expr>,
    },
    /// `test ? then : otherwise`, by truthiness, branches lazy.
    Cond {
        test: Box<Expr>,
        then: Box<Expr>,
        otherwise: Box<Expr>,
    },
    /// A built-in call evaluated in place (inside a lazy operand, or a
    /// built-in the transformer does not hoist).
    Call {
        f: BuiltinFn,
        site: SiteId,
        args: Vec<Expr>,
    },
    /// An IIFE (`(() => {...})()`): the value of its `return`, `undefined`
    /// when it falls off the end.
    Block(Box<Body>),
    /// `T.new(...)` (`$.get($.const.T, 0)?.new?.(args)`): the supplied
    /// fields in the order written, the others by default.
    New {
        udt: u32,
        args: Vec<(u32, Expr)>,
    },
    /// `obj.f`: guarded (`$.stockObjectReceiver(obj, "T.f").f`, an error on
    /// na) where the type checker knows the object's type, else a plain
    /// JavaScript member (`undefined` of a primitive).
    Field {
        object: Box<Expr>,
        udt: u32,
        field: u32,
        guard: bool,
    },
    /// `obj?.copy?.()`: a shallow copy of an object, `undefined` otherwise.
    CopyObject(Box<Expr>),
    /// `[...$.iter(id)][0]`, or `[...$.entries(id)][0] ?? []`: the first value
    /// a loop over a collection gives (its first `[i, x]`), `undefined` without
    /// one. In the slice of a request, where the body of a loop around it runs
    /// once (`pine-sema/src/cut.rs`).
    First {
        iterable: Box<Expr>,
        entries: bool,
    },
    /// A collection's method call, in place
    /// (`$.stockCollectionReceiver(id, "array", "get", frame).get(args)`):
    /// the receiver is evaluated and checked (RE10052 for na) before the
    /// arguments; `optional` (`$.get(id, 0)?.get?.(args)`, a receiver the
    /// transformer does not type): no check, `undefined` unless the
    /// receiver is an object. `f` gets the receiver first.
    Method {
        f: BuiltinFn,
        site: SiteId,
        receiver: Box<Expr>,
        args: Vec<Expr>,
        optional: bool,
    },
    /// `[a, b]`
    Tuple(Vec<Expr>),
    /// `$.toTuple(value, arity)` and `$.init`'s unwrapping: an array stays,
    /// anything else becomes `[NaN × arity]`.
    ToTuple {
        value: Box<Expr>,
        arity: usize,
        /// The variables declared, read or not (`_` has none).
        names: Rc<[Rc<str>]>,
    },
    /// `value[index]` of a tuple (`undefined` past its end).
    TupleGet {
        tuple: Box<Expr>,
        index: usize,
    },
    /// `local = value` used as a value (a loop value's `__result = t = v`).
    AssignLocal {
        local: LocalId,
        value: Box<Expr>,
    },
    /// `$.set(slot, value)` used as a value (a switch arm's `return
    /// $.set(...)`): `undefined`.
    SetSlot {
        slot: SlotId,
        value: Box<Expr>,
    },
    /// A stateful built-in (`ta.sma(p1, p2, "_ta0")`, `fixnan(p, "fixnan#0")`):
    /// the arguments are taken in order (records written), then `f` runs
    /// with the site's state `state` of the running frame, or of the script
    /// body when `main` (the built-in variables every path shares).
    Ta {
        f: crate::ta::TaFn,
        site: SiteId,
        state: u32,
        main: bool,
        args: Vec<TaArg>,
    },
    /// `$.call(f, "_fnN", ...args)`: the function runs in the frame of the
    /// path `caller path | call`; `undefined` comes back as NaN.
    CallUser {
        func: FuncId,
        call: u32,
        args: Vec<Expr>,
        /// `$.call(f, ["_fnN", "#main():12"], ...)`: the frame an error
        /// raised with a location appends when it leaves the call; only when
        /// the source mentions one of the framed built-ins' words
        /// (`stockBuiltinFrames`, `web/pine-execution-build.ts:267`).
        frame: Option<Rc<str>>,
    },
    /// `await request.security(pS, pT, pN, …)`: the value of the site's
    /// operand on the requested bars, chosen for this bar. `operand` is the
    /// temporary of its [`Step::Operand`] (its value is not read here: the
    /// dead-code analysis needs the reference).
    ///
    /// `depth`: the `calc_bars_count` argument.
    Request {
        site: u32,
        symbol: Box<Expr>,
        timeframe: Box<Expr>,
        /// The other arguments that are not constants, in their order.
        options: Vec<(RequestOption, Expr)>,
        operand: TempId,
    },
    /// `request.financial(p1, p2, …)` and its like, `request.splits(…)`: a
    /// number, by the bar's times and the arguments alone.
    Data {
        kind: DataKind,
        site: SiteId,
        /// One for each of its parameters, `undefined` for one left out.
        args: Vec<Expr>,
    },
    /// [`Expr::Request`] on the bars of another request, which does not need it: no
    /// request is made, the call gives its operand's value where that runs,
    /// else na. On a bar still forming the JavaScript engine refuses one it
    /// has not met on an earlier bar (R46).
    Skipped {
        site: u32,
        symbol: Box<Expr>,
        timeframe: Box<Expr>,
        value: Box<Expr>,
    },
}

impl Program {
    /// A readable dump of the IR (the statements, their hoisted steps and
    /// the call-site ids), comparable with the generated JavaScript
    /// (DESIGN.md §3, L3).
    pub fn dump(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "declaration {:?}", self.decl);
        for (i, slot) in self.slots.iter().enumerate() {
            let _ = writeln!(
                out,
                "slot {i} {} {:?} history {}{}",
                slot.name,
                slot.kind,
                slot.history,
                slot.func
                    .map_or(String::new(), |f| format!(" in function {f}"))
            );
        }
        for (i, f) in self.functions.iter().enumerate() {
            let params: Vec<&str> = f
                .params
                .iter()
                .map(|s| self.slots[*s as usize].name.as_str())
                .collect();
            let _ = writeln!(out, "function {i} {}({})", f.name, params.join(", "));
            for (slot, capture) in &f.captures {
                let _ = writeln!(
                    out,
                    "  capture {} = {capture:?}",
                    self.slots[*slot as usize].name
                );
            }
            self.dump_body(&f.body, 1, &mut out);
        }
        let _ = writeln!(out, "main");
        self.dump_body(&self.main, 1, &mut out);
        for (i, r) in self.requests.iter().enumerate() {
            let _ = writeln!(
                out,
                "request {i} line {} column {} instance {} gaps {} lookahead {} width {:?} quota {} direct {} everywhere {}{}",
                r.line, r.column, r.instance, r.gaps, r.lookahead, r.width,
                r.quota.as_deref().unwrap_or("-"), r.direct.is_some(), r.everywhere,
                r.intrabars.as_ref().map_or(String::new(), |i| format!(" {i:?}"))
            );
            let RequestPlace {
                within,
                through,
                way,
            } = &r.place;
            if !(within.is_empty() && way.is_empty()) {
                let _ = writeln!(out, "  within {within:?} through {through:?} way {way:?}");
            }
            let mut program = |name: &str, program: &Program| {
                let _ = writeln!(out, "  {name}");
                for line in program.dump().lines() {
                    let _ = writeln!(out, "  | {line}");
                }
            };
            for (kind, slice) in &r.slices {
                program(&format!("compiled {kind:?}"), slice);
            }
            match &r.plan {
                Plan::Pending => {}
                Plan::Columns(columns) => {
                    let _ = writeln!(out, "  columns {columns:?}");
                    if r.limited.is_some() {
                        let _ = writeln!(out, "  or the script on its last own bars");
                    }
                }
                Plan::Run(slice) => program("runs", slice),
                Plan::Paths(paths) => {
                    for (path, slice) in paths.iter() {
                        program(&format!("runs for {path:?}"), slice);
                    }
                }
            }
        }
        out
    }

    fn dump_step(&self, step: &Step, pad: &str, out: &mut String) {
        match step {
            Step::Temp { id, expr } => {
                let _ = writeln!(out, "{pad}temp_{id} = {}", ExprDump(expr, self));
            }
            Step::Record {
                slot, temp, expr, ..
            } => {
                let _ = writeln!(
                    out,
                    "{pad}{} (temp_{temp}) = param {}",
                    self.slots[*slot as usize].name,
                    ExprDump(expr, self)
                );
            }
            Step::Operand(o) => {
                let _ = writeln!(out, "{pad}operand of request {}", o.site);
                let inner = format!("{pad}  ");
                for step in &o.steps {
                    self.dump_step(step, &inner, out);
                }
                let _ = writeln!(out, "{inner}temp_{} = {}", o.temp, ExprDump(&o.value, self));
            }
            Step::Capture { expr } => {
                let _ = writeln!(out, "{pad}capture {}", ExprDump(expr, self));
            }
        }
    }

    fn dump_body(&self, body: &Body, depth: usize, out: &mut String) {
        let pad = "  ".repeat(depth);
        for stmt in &body.stmts {
            for step in &stmt.prelude {
                self.dump_step(step, &pad, out);
            }
            let name = |s: &SlotId| self.slots[*s as usize].name.clone();
            let line = stmt.line;
            match &stmt.kind {
                StmtKind::Init { slot, value } => {
                    let _ = writeln!(
                        out,
                        "{pad}{line}: init {} = {}",
                        name(slot),
                        ExprDump(value, self)
                    );
                }
                StmtKind::InitVar { slot, value } => {
                    let _ = writeln!(
                        out,
                        "{pad}{line}: initvar {} = {}",
                        name(slot),
                        ExprDump(value, self)
                    );
                }
                StmtKind::InitVarThunk { slot, value } => {
                    let _ = writeln!(
                        out,
                        "{pad}{line}: initvar {} = () => {}",
                        name(slot),
                        ExprDump(value, self)
                    );
                }
                StmtKind::InitVarLoop { slot, value } => {
                    let _ = writeln!(
                        out,
                        "{pad}{line}: initvar-loop {} = {}",
                        name(slot),
                        ExprDump(value, self)
                    );
                }
                StmtKind::Set { slot, value } => {
                    let _ = writeln!(
                        out,
                        "{pad}{line}: set {} = {}",
                        name(slot),
                        ExprDump(value, self)
                    );
                }
                StmtKind::SetLocal { local, value } => {
                    let _ = writeln!(out, "{pad}{line}: local{local} = {}", ExprDump(value, self));
                }
                StmtKind::Destroy { slot } => {
                    let _ = writeln!(out, "{pad}{line}: destroy {}", name(slot));
                }
                StmtKind::SetField {
                    object,
                    udt,
                    field,
                    value,
                    guard,
                    op,
                    ..
                } => {
                    let t = &self.types[*udt as usize];
                    let _ = writeln!(
                        out,
                        "{pad}{line}: setfield {}{}.{} {}= {}",
                        if *guard { "guarded " } else { "" },
                        ExprDump(object, self),
                        t.names[*field as usize],
                        op.map_or("", |o| o.name()),
                        ExprDump(value, self)
                    );
                }
                StmtKind::Expr(e) => {
                    let _ = writeln!(out, "{pad}{line}: expr {}", ExprDump(e, self));
                }
                StmtKind::If {
                    test,
                    then,
                    otherwise,
                } => {
                    let _ = writeln!(out, "{pad}{line}: if {}", ExprDump(test, self));
                    self.dump_body(then, depth + 1, out);
                    if let Some(o) = otherwise {
                        let _ = writeln!(out, "{pad}else");
                        self.dump_body(o, depth + 1, out);
                    }
                }
                StmtKind::ForIn(f) => {
                    let _ = writeln!(
                        out,
                        "{pad}{line}: for {}local{} in {}",
                        f.index.map_or(String::new(), |i| format!("local{i}, ")),
                        f.value,
                        ExprDump(&f.iterable, self)
                    );
                    self.dump_body(&f.body, depth + 1, out);
                }
                StmtKind::For(f) => {
                    let _ = writeln!(
                        out,
                        "{pad}{line}: for local{} = {} to {} by {}",
                        f.counter,
                        ExprDump(&f.from, self),
                        ExprDump(&f.to, self),
                        f.step
                            .as_ref()
                            .map_or("1".to_string(), |s| ExprDump(s, self).to_string())
                    );
                    self.dump_body(&f.body, depth + 1, out);
                }
                StmtKind::While { test, body } => {
                    let _ = writeln!(out, "{pad}{line}: while {}", ExprDump(test, self));
                    self.dump_body(body, depth + 1, out);
                }
                StmtKind::Break => {
                    let _ = writeln!(out, "{pad}{line}: break");
                }
                StmtKind::Continue => {
                    let _ = writeln!(out, "{pad}{line}: continue");
                }
                StmtKind::Return(e) => {
                    let _ = writeln!(out, "{pad}{line}: return {}", ExprDump(e, self));
                }
            }
        }
    }

    /// The hoisted built-in calls in the order the generated JavaScript
    /// writes them (`math.max`, `plot`, ...): the L3 schedule the comparison
    /// harness checks against its `const temp_N = ns.f(...)` lines.
    pub fn hoisted_calls(&self) -> Vec<String> {
        let mut out = Vec::new();
        self.hoisted_in(&self.main, &mut out);
        out
    }

    fn hoisted_in(&self, body: &Body, out: &mut Vec<String>) {
        for stmt in &body.stmts {
            for step in &stmt.prelude {
                if let Step::Temp {
                    expr: Expr::Call { site, .. } | Expr::Ta { site, .. },
                    ..
                } = step
                {
                    out.push(self.sites[*site as usize].name.to_string());
                }
            }
            match &stmt.kind {
                StmtKind::Init { value, .. }
                | StmtKind::InitVar { value, .. }
                | StmtKind::InitVarLoop { value, .. }
                | StmtKind::InitVarThunk { value, .. }
                | StmtKind::Set { value, .. }
                | StmtKind::SetLocal { value, .. }
                | StmtKind::Expr(value)
                | StmtKind::SetField { value, .. }
                | StmtKind::Return(value) => self.hoisted_in_expr(value, out),
                StmtKind::If {
                    then, otherwise, ..
                } => {
                    self.hoisted_in(then, out);
                    if let Some(o) = otherwise {
                        self.hoisted_in(o, out);
                    }
                }
                StmtKind::For(f) => self.hoisted_in(&f.body, out),
                StmtKind::ForIn(f) => self.hoisted_in(&f.body, out),
                StmtKind::While { body, .. } => self.hoisted_in(body, out),
                StmtKind::Destroy { .. } | StmtKind::Break | StmtKind::Continue => {}
            }
        }
    }

    fn hoisted_in_expr(&self, e: &Expr, out: &mut Vec<String>) {
        match e {
            Expr::Block(body) => self.hoisted_in(body, out),
            Expr::ToTuple { value, .. } => self.hoisted_in_expr(value, out),
            _ => {}
        }
    }
}

struct ExprDump<'a>(&'a Expr, &'a Program);

struct OffsetDump<'a>(&'a Offset, &'a Program);

impl fmt::Display for OffsetDump<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.0 {
            Offset::Const(n) => write!(f, "{n}"),
            Offset::Checked {
                value,
                limit,
                frame,
            } => {
                write!(f, "checked({}, {limit}, {frame})", ExprDump(value, self.1))
            }
        }
    }
}

impl fmt::Display for ExprDump<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let p = self.1;
        match self.0 {
            Expr::Const(Value::Str(s)) => write!(f, "{s:?}"),
            Expr::Const(v) | Expr::Named { value: v, .. } => write!(f, "{v}"),
            Expr::Temp(id) => write!(f, "temp_{id}"),
            Expr::Local(id) => write!(f, "local{id}"),
            Expr::Read { slot, offset } => match offset {
                Offset::Const(n) if *n == 0.0 => write!(f, "{}", p.slots[*slot as usize].name),
                o => write!(f, "{}[{}]", p.slots[*slot as usize].name, OffsetDump(o, p)),
            },
            Expr::Series { series, offset } => match offset {
                Offset::Const(n) if *n == 0.0 => write!(f, "{}", series.name()),
                o => write!(f, "{}[{}]", series.name(), OffsetDump(o, p)),
            },
            Expr::RecordRead { slot, offset, .. } => {
                write!(
                    f,
                    "{}[{}]",
                    p.slots[*slot as usize].name,
                    OffsetDump(offset, p)
                )
            }
            Expr::Record {
                slot,
                value,
                offset,
                ..
            } => write!(
                f,
                "param({}, {}, {})",
                ExprDump(value, p),
                OffsetDump(offset, p),
                p.slots[*slot as usize].name
            ),
            Expr::BarState(s) => write!(f, "barstate.{}", s.name()),
            Expr::Leftover => f.write_str("undefined"),
            Expr::Env(i) => write!(f, "env{i}"),
            Expr::Unary { op, arg } => write!(f, "{}({})", op.name(), ExprDump(arg, p)),
            Expr::Binary { op, left, right } => write!(
                f,
                "({} {} {})",
                ExprDump(left, p),
                op.name(),
                ExprDump(right, p)
            ),
            Expr::Native { op, left, right } => write!(
                f,
                "({} native{} {})",
                ExprDump(left, p),
                op.name(),
                ExprDump(right, p)
            ),
            Expr::StrictEq { left, right } => {
                write!(f, "({} === {})", ExprDump(left, p), ExprDump(right, p))
            }
            Expr::Logical { and, left, right } => write!(
                f,
                "({} {} {})",
                ExprDump(left, p),
                if *and { "&&" } else { "||" },
                ExprDump(right, p)
            ),
            Expr::Cond {
                test,
                then,
                otherwise,
            } => write!(
                f,
                "({} ? {} : {})",
                ExprDump(test, p),
                ExprDump(then, p),
                ExprDump(otherwise, p)
            ),
            Expr::Call { site, args, .. } => {
                let site = &p.sites[*site as usize];
                write!(f, "{}[{}](", site.name, site.id)?;
                for (i, arg) in args.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    if let Some(name) = site.params.get(i) {
                        write!(f, "{name}=")?;
                    }
                    write!(f, "{}", ExprDump(arg, p))?;
                }
                f.write_str(")")
            }
            Expr::Block(body) => {
                let mut text = String::new();
                p.dump_body(body, 3, &mut text);
                write!(f, "(() => {{\n{text}    }})()")
            }
            Expr::New { udt, args } => {
                write!(f, "{}.new(", p.types[*udt as usize].name)?;
                for (i, (field, arg)) in args.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    write!(
                        f,
                        "{}={}",
                        p.types[*udt as usize].names[*field as usize],
                        ExprDump(arg, p)
                    )?;
                }
                f.write_str(")")
            }
            Expr::Field {
                object,
                udt,
                field,
                guard,
            } => write!(
                f,
                "{}{}{}",
                ExprDump(object, p),
                if *guard { "!." } else { "." },
                p.types[*udt as usize].names[*field as usize]
            ),
            Expr::CopyObject(object) => write!(f, "{}?.copy()", ExprDump(object, p)),
            Expr::First { iterable, entries } => {
                let kind = if *entries { "entry" } else { "element" };
                write!(f, "(first {kind} of {})", ExprDump(iterable, p))
            }
            Expr::Method {
                site,
                receiver,
                args,
                optional,
                ..
            } => {
                let site = &p.sites[*site as usize];
                let dot = if *optional { "?." } else { "." };
                write!(f, "{}{dot}{}(", ExprDump(receiver, p), site.name)?;
                for (i, arg) in args.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    write!(f, "{}", ExprDump(arg, p))?;
                }
                f.write_str(")")
            }
            Expr::Tuple(items) => {
                f.write_str("[")?;
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    write!(f, "{}", ExprDump(item, p))?;
                }
                f.write_str("]")
            }
            Expr::ToTuple { value, arity, .. } => {
                write!(f, "toTuple({}, {arity})", ExprDump(value, p))
            }
            Expr::TupleGet { tuple, index } => write!(f, "{}[{index}]", ExprDump(tuple, p)),
            Expr::AssignLocal { local, value } => {
                write!(f, "(local{local} = {})", ExprDump(value, p))
            }
            Expr::SetSlot { slot, value } => write!(
                f,
                "set({}, {})",
                p.slots[*slot as usize].name,
                ExprDump(value, p)
            ),
            Expr::Ta {
                site,
                state,
                main,
                args,
                ..
            } => {
                let site = &p.sites[*site as usize];
                write!(
                    f,
                    "{}[{}state{state}](",
                    site.name,
                    if *main { "main " } else { "" }
                )?;
                for (i, arg) in args.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    if let Some(name) = site.params.get(i) {
                        write!(f, "{name}=")?;
                    }
                    match &arg.source {
                        TaSource::Series(s) => write!(f, "{}", s.name())?,
                        TaSource::Slot(s) => write!(f, "{}", p.slots[*s as usize].name)?,
                        TaSource::Record { slot, value } => {
                            write!(f, "{}:{}", p.slots[*slot as usize].name, ExprDump(value, p))?
                        }
                        TaSource::Value(value) => write!(f, "{}", ExprDump(value, p))?,
                    }
                    if let Some(o) = &arg.dynamic {
                        write!(f, "[{}]", OffsetDump(o, p))?;
                    } else if arg.offset != 0.0 {
                        write!(f, "[{}]", arg.offset)?;
                    }
                }
                f.write_str(")")
            }
            Expr::CallUser {
                func, call, args, ..
            } => {
                write!(f, "{}[_fn{call}](", p.functions[*func as usize].name)?;
                for (i, arg) in args.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    write!(f, "{}", ExprDump(arg, p))?;
                }
                f.write_str(")")
            }
            Expr::Skipped {
                site,
                symbol,
                timeframe,
                value,
            } => write!(
                f,
                "(request {site} not made: {}, {}, {})",
                ExprDump(symbol, p),
                ExprDump(timeframe, p),
                ExprDump(value, p)
            ),
            Expr::Data { kind, args, .. } => {
                write!(f, "request.{}[](", kind.name())?;
                for (i, a) in args.iter().enumerate() {
                    let comma = if i > 0 { ", " } else { "" };
                    write!(f, "{comma}{}", ExprDump(a, p))?;
                }
                f.write_str(")")
            }
            Expr::Request {
                site,
                symbol,
                timeframe,
                options,
                ..
            } => {
                write!(
                    f,
                    "request.security[{site}]({}, {}",
                    ExprDump(symbol, p),
                    ExprDump(timeframe, p)
                )?;
                for (option, e) in options {
                    let name = match option {
                        RequestOption::Count => "calc_bars_count",
                        RequestOption::Gaps => "gaps",
                        RequestOption::Lookahead => "lookahead",
                        RequestOption::IgnoreSymbol => "ignore_invalid_symbol",
                        RequestOption::IgnoreTimeframe => "ignore_invalid_timeframe",
                        RequestOption::Currency => "currency",
                    };
                    write!(f, ", {name}={}", ExprDump(e, p))?;
                }
                f.write_str(")")
            }
        }
    }
}
