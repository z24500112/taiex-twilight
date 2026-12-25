// SPDX-License-Identifier: AGPL-3.0-only

//! The catalogue of built-ins (DESIGN.md §2.2): for each, its parameters,
//! the static types it accepts and returns, how the transformer schedules
//! it (hoisted into the statement's prelude or evaluated in place) and its
//! implementation.

use pine_vm::BuiltinFn;

use crate::{array, clock, color, core, datetime, map, math, matrix, projection, string, ticker};

/// The drawings a script makes and changes (`label.new`, `line.new`, …).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Drawing {
    Label,
    Line,
    Box,
    Linefill,
    Polyline,
    Table,
}

impl Drawing {
    /// Its type's name, which is its namespace's.
    pub fn name(self) -> &'static str {
        match self {
            Drawing::Label => "label",
            Drawing::Line => "line",
            Drawing::Box => "box",
            Drawing::Linefill => "linefill",
            Drawing::Polyline => "polyline",
            Drawing::Table => "table",
        }
    }

    pub fn from_name(name: &str) -> Option<Drawing> {
        Some(match name {
            "label" => Drawing::Label,
            "line" => Drawing::Line,
            "box" => Drawing::Box,
            "linefill" => Drawing::Linefill,
            "polyline" => Drawing::Polyline,
            "table" => Drawing::Table,
            _ => return None,
        })
    }

    /// The namespace of a built-in's name (`line.new`, `label.method.set_x`).
    pub fn of(name: &str) -> Option<Drawing> {
        Drawing::from_name(name.split_once('.')?.0)
    }
}

/// A static type as far as the compiler tracks one (DESIGN.md §1.11.1). The
/// runtime is dynamically typed; these decide which scripts the compiler
/// accepts and which overloads apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ty {
    Int,
    Float,
    Bool,
    Str,
    Color,
    /// The `na` literal.
    Na,
    /// Not known statically (a mixed-type JavaScript result).
    Unknown,
    /// `array<T>` (M2 phase 5).
    Array(Elem),
    /// An object of a user-defined type (its index in the program's types).
    Udt(u32),
    /// A member of an enum (a title string at run time, §4 T9).
    Enum(u32),
    /// `map<K, V>`.
    Map(Elem, Elem),
    /// `matrix<T>`.
    Matrix(Elem),
    /// A drawing (`label.new`, M2 phase 7; `line.new` and the others, M4).
    Drawing(Drawing),
    /// What `plot()` and `hline()` return (`fill()`'s arguments).
    Plot,
    /// `display.*`: where a plot shows.
    Display,
    /// What `strategy.opentrades` and `strategy.closedtrades` give: an object that
    /// acts as a number in most places. What tells the two apart refuses it, or
    /// does what JavaScript does with an object (DESIGN.md §4 T216).
    Trades,
    /// That, or a number: only the script's run knows which.
    TradesOrInt,
    TradesOrFloat,
}

/// The element type of an array as the compiler tracks it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Elem {
    Int,
    Float,
    Bool,
    Str,
    Color,
    /// Objects of a user-defined type.
    Udt(u32),
    /// Drawings.
    Drawing(Drawing),
    /// Mixed or unknown elements.
    Any,
}

impl Elem {
    /// The element type of values of type `t`.
    pub fn of(t: Ty) -> Elem {
        match t {
            Ty::Int => Elem::Int,
            Ty::Float | Ty::Na => Elem::Float,
            Ty::Bool => Elem::Bool,
            Ty::Str => Elem::Str,
            Ty::Color => Elem::Color,
            Ty::Udt(id) => Elem::Udt(id),
            Ty::Drawing(d) => Elem::Drawing(d),
            _ => Elem::Any,
        }
    }

    /// The type of one element.
    pub fn ty(self) -> Ty {
        match self {
            Elem::Int => Ty::Int,
            Elem::Float => Ty::Float,
            Elem::Bool => Ty::Bool,
            Elem::Str => Ty::Str,
            Elem::Color => Ty::Color,
            Elem::Udt(id) => Ty::Udt(id),
            Elem::Drawing(d) => Ty::Drawing(d),
            Elem::Any => Ty::Unknown,
        }
    }

    /// `int`, `float`, ... as written in `array<…>`.
    pub fn from_name(name: &str) -> Option<Elem> {
        Some(match name {
            "int" => Elem::Int,
            "float" => Elem::Float,
            "bool" => Elem::Bool,
            "string" => Elem::Str,
            "color" => Elem::Color,
            name => Elem::Drawing(Drawing::from_name(name)?),
        })
    }
}

impl Ty {
    /// The type where the count of [`Ty::Trades`] and the number are the same.
    pub fn counted(self) -> Ty {
        match self {
            Ty::Trades | Ty::TradesOrInt => Ty::Int,
            Ty::TradesOrFloat => Ty::Float,
            t => t,
        }
    }

    /// [`Ty::Trades`], or perhaps.
    pub fn is_trades(self) -> bool {
        matches!(self, Ty::Trades | Ty::TradesOrInt | Ty::TradesOrFloat)
    }

    pub fn is_numeric(self) -> bool {
        matches!(self, Ty::Int | Ty::Float | Ty::Na)
    }

    pub fn name(self) -> &'static str {
        match self {
            Ty::Int => "int",
            Ty::Float => "float",
            Ty::Bool => "bool",
            Ty::Str => "string",
            Ty::Color => "color",
            Ty::Na => "na",
            Ty::Unknown => "unknown",
            Ty::Array(e) => match e {
                Elem::Int => "array<int>",
                Elem::Float => "array<float>",
                Elem::Bool => "array<bool>",
                Elem::Str => "array<string>",
                Elem::Color => "array<color>",
                Elem::Udt(_) | Elem::Drawing(_) | Elem::Any => "array",
            },
            Ty::Udt(_) => "object",
            Ty::Enum(_) => "enum",
            Ty::Map(..) => "map",
            Ty::Matrix(_) => "matrix",
            Ty::Drawing(d) => d.name(),
            Ty::Plot => "plot",
            Ty::Display => "plot_display",
            Ty::Trades | Ty::TradesOrInt | Ty::TradesOrFloat => "trades",
        }
    }

    /// The type of a value that may come from either of two expressions.
    pub fn join(self, other: Ty) -> Ty {
        match (self, other) {
            (a, b) if a == b => a,
            // A bool is never na in v6: `bool x = na` is a compile error.
            (Ty::Na, Ty::Bool) | (Ty::Bool, Ty::Na) => Ty::Unknown,
            (Ty::Na, b) | (b, Ty::Na) => b,
            (Ty::Int, Ty::Float) | (Ty::Float, Ty::Int) => Ty::Float,
            (a, b) if (a.is_trades() || b.is_trades()) => match (a.counted(), b.counted()) {
                (Ty::Int, Ty::Int) => Ty::TradesOrInt,
                (Ty::Int | Ty::Float, Ty::Int | Ty::Float) => Ty::TradesOrFloat,
                _ => Ty::Unknown,
            },
            // An array of numbers: the array itself knows which (`array.from`
            // of whole numbers gives either, §4 T92).
            (Ty::Array(Elem::Int), Ty::Array(Elem::Float))
            | (Ty::Array(Elem::Float), Ty::Array(Elem::Int)) => Ty::Array(Elem::Float),
            _ => Ty::Unknown,
        }
    }
}

/// How the generated JavaScript evaluates a call (DESIGN.md §1.5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Schedule {
    /// A namespace call: `const temp_N = ns.f(...)` ahead of the statement,
    /// except inside a lazy operand.
    Hoisted,
    /// Evaluated where it is written (`nz(p1, p2)`, `int(p1)`, ...).
    InPlace,
}

/// The arguments a built-in accepts (anything else is refused by the
/// compiler as not supported, since the JavaScript engine's checks or its
/// JavaScript coercions would decide).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Accepts {
    /// int, float or na.
    Numeric,
    /// Numeric, a string or a colour: not bool (`na(bool)`, `nz(bool)` are
    /// compile errors).
    NotBool,
    /// Numeric or bool.
    NumericOrBool,
    /// A string (or na): `rr(x)` of the string built-ins.
    Str,
    /// A colour (or na).
    Color,
    /// Numeric, bool or a string: a value `str.tostring` or `str.format`
    /// prints (a colour is a compile error there, CE10123).
    Printable,
    /// A literal pattern: `str.tostring`'s format (a string literal or a
    /// `format.*` constant other than `format.mintick`), `str.format`'s
    /// pattern (a string literal); checked by the compiler.
    Pattern,
    /// An array (or na: RE10052 at run time).
    Array,
    /// A drawing of this kind (or na).
    Label,
    Line,
    Box,
    Linefill,
    Table,
    /// Any value: it is not read.
    Anything,
    /// A map (or na: RE10037 at run time).
    Map,
    /// A matrix (or na: RE10053 at run time).
    Matrix,
    /// A number or a matrix (`matrix.sum(id1, id2)`).
    MatrixOrNumeric,
    /// A value of a known type (an array element: the array checks it at
    /// run time, `gd`).
    Element,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Returns {
    Bool,
    Int,
    Float,
    /// int when every argument is int, else float.
    Numeric,
    /// The first argument's type (the second's when the first is `na`).
    First,
    /// `math.round`: int with one argument, float with two.
    Round,
    Str,
    Color,
    /// The element type of the first argument's array.
    Elem,
    /// The first argument's array type.
    SameArray,
    /// A new array of these elements.
    ArrayOf(Elem),
    /// `undefined` (a mutation): only a statement may use it.
    Void,
    /// The value type of the first argument's map.
    MapValue,
    /// An array of the first argument's map's keys.
    MapKeys,
    /// An array of the first argument's map's values.
    MapValues,
    /// A new matrix of these elements.
    MatrixOf(Elem),
    /// An array of the first argument's matrix's elements (a row, a
    /// column).
    MatrixLine,
}

pub struct FunctionDef {
    pub name: &'static str,
    pub params: &'static [&'static str],
    pub min_args: usize,
    /// The last parameter repeats (`math.max(number0, number1, ...)`).
    pub variadic: bool,
    pub accepts: Accepts,
    /// Per parameter, when they differ (the last one repeats for a
    /// variadic function); empty: `accepts` for every argument.
    pub kinds: &'static [Accepts],
    pub returns: Returns,
    pub schedule: Schedule,
    pub f: BuiltinFn,
}

macro_rules! def {
    ($name:literal, [$($p:literal),*], $min:expr, $var:expr, $acc:ident, $ret:ident, $sched:ident, $f:path) => {
        FunctionDef {
            name: $name,
            params: &[$($p),*],
            min_args: $min,
            variadic: $var,
            accepts: Accepts::$acc,
            kinds: &[],
            returns: Returns::$ret,
            schedule: Schedule::$sched,
            f: $f,
        }
    };
}

/// A return kind, `ArrayOfFloat` for `Returns::ArrayOf(Elem::Float)`.
macro_rules! ret {
    (ArrayOfFloat) => {
        Returns::ArrayOf(Elem::Float)
    };
    (ArrayOfInt) => {
        Returns::ArrayOf(Elem::Int)
    };
    (ArrayOfBool) => {
        Returns::ArrayOf(Elem::Bool)
    };
    (ArrayOfStr) => {
        Returns::ArrayOf(Elem::Str)
    };
    (ArrayOfLabel) => {
        Returns::ArrayOf(Elem::Drawing(Drawing::Label))
    };
    (ArrayOfLine) => {
        Returns::ArrayOf(Elem::Drawing(Drawing::Line))
    };
    (ArrayOfBox) => {
        Returns::ArrayOf(Elem::Drawing(Drawing::Box))
    };
    (ArrayOfLinefill) => {
        Returns::ArrayOf(Elem::Drawing(Drawing::Linefill))
    };
    (ArrayOfTable) => {
        Returns::ArrayOf(Elem::Drawing(Drawing::Table))
    };
    (ArrayOfColor) => {
        Returns::ArrayOf(Elem::Color)
    };
    (MatrixOfFloat) => {
        Returns::MatrixOf(Elem::Float)
    };
    (MatrixOfInt) => {
        Returns::MatrixOf(Elem::Int)
    };
    (MatrixOfBool) => {
        Returns::MatrixOf(Elem::Bool)
    };
    (MatrixOfStr) => {
        Returns::MatrixOf(Elem::Str)
    };
    (MatrixOfColor) => {
        Returns::MatrixOf(Elem::Color)
    };
    (MatrixOfLabel) => {
        Returns::MatrixOf(Elem::Drawing(Drawing::Label))
    };
    (MatrixOfLine) => {
        Returns::MatrixOf(Elem::Drawing(Drawing::Line))
    };
    (MatrixOfBox) => {
        Returns::MatrixOf(Elem::Drawing(Drawing::Box))
    };
    (MatrixOfLinefill) => {
        Returns::MatrixOf(Elem::Drawing(Drawing::Linefill))
    };
    (MatrixOfTable) => {
        Returns::MatrixOf(Elem::Drawing(Drawing::Table))
    };
    ($r:ident) => {
        Returns::$r
    };
}

/// A namespace built-in with a kind per parameter, hoisted.
macro_rules! ns {
    ($name:literal, [$($p:literal : $k:ident),*], $min:expr, $var:expr, $ret:ident, $f:expr) => {
        FunctionDef {
            name: $name,
            params: &[$($p),*],
            min_args: $min,
            variadic: $var,
            accepts: Accepts::Numeric,
            kinds: &[$(Accepts::$k),*],
            returns: ret!($ret),
            schedule: Schedule::Hoisted,
            f: $f,
        }
    };
}

impl FunctionDef {
    /// What argument `i` accepts.
    pub fn kind(&self, i: usize) -> Accepts {
        if self.kinds.is_empty() {
            self.accepts
        } else {
            *self
                .kinds
                .get(i)
                .unwrap_or(self.kinds.last().expect("kinds"))
        }
    }
}

static FUNCTIONS: &[FunctionDef] = &[
    ns!("ticker.new", ["prefix": Str, "ticker": Str, "session": Str, "adjustment": Str,
        "backadjustment": Str, "settlement_as_close": Str], 2, false, Str, |_, _, args| ticker::new(args)),
    ns!("ticker.modify", ["tickerid": Str, "session": Str, "adjustment": Str,
        "backadjustment": Str, "settlement_as_close": Str], 1, false, Str, |_, _, args| ticker::modify(args)),
    ns!("ticker.inherit", ["from_tickerid": Str, "symbol": Str], 2, false, Str, |_, _, args| ticker::inherit(args)),
    ns!("syminfo.prefix", ["symbol": Str], 1, false, Str, |_, _, args| ticker::part(args, false)),
    ns!("syminfo.ticker", ["symbol": Str], 1, false, Str, |_, _, args| ticker::part(args, true)),
    ns!("ticker.standard", ["symbol": Str], 0, false, Str, |_, _, args| ticker::standard(args)),
    ns!("ticker.heikinashi", ["symbol": Str], 1, false, Str, |_, _, args| ticker::heikinashi(args)),
    ns!("ticker.renko", ["symbol": Str, "style": Str, "param": Numeric,
        "request_wicks": NumericOrBool, "source": Str], 3, false, Str, |_, _, args| ticker::renko(args)),
    ns!("ticker.kagi", ["symbol": Str, "reversal": Numeric, "style": Str], 2, false, Str, |_, _, args| ticker::kagi(args)),
    ns!("ticker.linebreak", ["symbol": Str, "number_of_lines": Numeric], 2, false, Str, |_, _, args| ticker::linebreak(args)),
    ns!("ticker.pointfigure", ["symbol": Str, "source": Str, "style": Str, "param": Numeric,
        "reversal": Numeric], 5, false, Str, |_, _, args| ticker::pointfigure(args)),
    ns!("runtime.error", ["message": Str], 1, false, Void, core::runtime_error),
    def!("na", ["x"], 1, false, NotBool, Bool, Hoisted, core::na),
    def!(
        "nz",
        ["source", "replacement"],
        1,
        false,
        NotBool,
        First,
        InPlace,
        core::nz
    ),
    def!("int", ["x"], 1, false, Numeric, Int, InPlace, core::int),
    def!(
        "float",
        ["x"],
        1,
        false,
        Numeric,
        Float,
        InPlace,
        core::float
    ),
    def!(
        "bool",
        ["x"],
        1,
        false,
        NumericOrBool,
        Bool,
        InPlace,
        core::bool
    ),
    def!(
        "math.abs",
        ["number"],
        1,
        false,
        Numeric,
        Numeric,
        Hoisted,
        math::abs
    ),
    def!(
        "math.ceil",
        ["number"],
        1,
        false,
        Numeric,
        Int,
        Hoisted,
        math::ceil
    ),
    def!(
        "math.floor",
        ["number"],
        1,
        false,
        Numeric,
        Int,
        Hoisted,
        math::floor
    ),
    def!(
        "math.round",
        ["number", "precision"],
        1,
        false,
        Numeric,
        Round,
        Hoisted,
        math::round
    ),
    def!(
        "math.sign",
        ["number"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::sign
    ),
    def!(
        "math.sqrt",
        ["number"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::sqrt
    ),
    def!(
        "math.exp",
        ["number"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::exp
    ),
    def!(
        "math.log",
        ["number"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::log
    ),
    def!(
        "math.log10",
        ["number"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::log10
    ),
    def!(
        "math.pow",
        ["base", "exponent"],
        2,
        false,
        Numeric,
        Float,
        Hoisted,
        math::pow
    ),
    def!(
        "math.sin",
        ["angle"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::sin
    ),
    def!(
        "math.cos",
        ["angle"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::cos
    ),
    def!(
        "math.tan",
        ["angle"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::tan
    ),
    def!(
        "math.asin",
        ["angle"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::asin
    ),
    def!(
        "math.acos",
        ["angle"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::acos
    ),
    def!(
        "math.atan",
        ["angle"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::atan
    ),
    def!(
        "math.todegrees",
        ["radians"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::todegrees
    ),
    def!(
        "math.toradians",
        ["degrees"],
        1,
        false,
        Numeric,
        Float,
        Hoisted,
        math::toradians
    ),
    def!(
        "math.max",
        ["number0", "number1"],
        1,
        true,
        Numeric,
        Numeric,
        Hoisted,
        math::max
    ),
    def!(
        "math.min",
        ["number0", "number1"],
        1,
        true,
        Numeric,
        Numeric,
        Hoisted,
        math::min
    ),
    def!(
        "math.avg",
        ["number0", "number1"],
        1,
        true,
        Numeric,
        Float,
        Hoisted,
        math::avg
    ),
    // `str.*` (DESIGN.md §1.8.4; `string.rs`).
    ns!("str.tostring", ["value": Printable, "format": Pattern], 1, false, Str, string::tostring),
    ns!("str.tonumber", ["string": Str], 1, false, Float, string::tonumber),
    ns!("str.length", ["string": Str], 1, false, Int, string::length),
    ns!("str.lower", ["source": Str], 1, false, Str, string::lower),
    ns!("str.upper", ["source": Str], 1, false, Str, string::upper),
    ns!("str.trim", ["source": Str], 1, false, Str, string::trim),
    ns!("str.contains", ["source": Str, "str": Str], 2, false, Bool, string::contains),
    ns!("str.startswith", ["source": Str, "str": Str], 2, false, Bool, string::startswith),
    ns!("str.endswith", ["source": Str, "str": Str], 2, false, Bool, string::endswith),
    ns!("str.match", ["source": Str, "regex": Str], 2, false, Str, string::match_first),
    ns!("str.pos", ["source": Str, "str": Str], 2, false, Int, string::pos),
    ns!(
        "str.substring",
        ["source": Str, "begin_pos": Numeric, "end_pos": Numeric],
        2,
        false,
        Str,
        string::substring
    ),
    ns!(
        "str.repeat",
        ["source": Str, "repeat": Numeric, "separator": Str],
        2,
        false,
        Str,
        string::repeat
    ),
    ns!(
        "str.replace",
        ["source": Str, "target": Str, "replacement": Str, "occurrence": Numeric],
        3,
        false,
        Str,
        string::replace
    ),
    ns!(
        "str.replace_all",
        ["source": Str, "target": Str, "replacement": Str],
        3,
        false,
        Str,
        string::replace_all
    ),
    ns!(
        "str.format",
        ["formatString": Pattern, "arg0": Printable],
        1,
        true,
        Str,
        string::format
    ),
    // `color.*` (DESIGN.md §1.8.5; `color.rs`).
    ns!("color.new", ["color": Color, "transp": Numeric], 2, false, Color, color::new),
    ns!(
        "color.rgb",
        ["red": Numeric, "green": Numeric, "blue": Numeric, "transp": Numeric],
        3,
        false,
        Color,
        color::rgb
    ),
    ns!(
        "color.from_gradient",
        [
            "value": Numeric,
            "bottom_value": Numeric,
            "top_value": Numeric,
            "bottom_color": Color,
            "top_color": Color
        ],
        5,
        false,
        Color,
        color::from_gradient
    ),
    ns!("color", ["x": Color], 1, false, Color, color::any),
    ns!("label", ["x": Label], 1, false, First, core::drawing),
    ns!("line", ["x": Line], 1, false, First, core::drawing),
    ns!("box", ["x": Box], 1, false, First, core::drawing),
    ns!("linefill", ["x": Linefill], 1, false, First, core::drawing),
    ns!("table", ["x": Table], 1, false, First, core::drawing),
    ns!("color.r", ["color": Color], 1, false, Float, color::r),
    ns!("color.g", ["color": Color], 1, false, Float, color::g),
    ns!("color.b", ["color": Color], 1, false, Float, color::b),
    ns!("color.t", ["color": Color], 1, false, Float, color::t),
    ns!(
        "str.format_time",
        ["time": Numeric, "format": Str, "timezone": Str],
        1,
        false,
        Str,
        datetime::format_time
    ),
    // The calendar (`clock.rs`): `hour.any(p1, p2)`.
    ns!("year", ["time": Numeric, "timezone": Str], 0, false, Int, clock::year),
    ns!("month", ["time": Numeric, "timezone": Str], 0, false, Int, clock::month),
    ns!("weekofyear", ["time": Numeric, "timezone": Str], 0, false, Int, clock::weekofyear),
    ns!("dayofmonth", ["time": Numeric, "timezone": Str], 0, false, Int, clock::dayofmonth),
    ns!("dayofweek", ["time": Numeric, "timezone": Str], 0, false, Int, clock::dayofweek),
    ns!("hour", ["time": Numeric, "timezone": Str], 0, false, Int, clock::hour),
    ns!("minute", ["time": Numeric, "timezone": Str], 0, false, Int, clock::minute),
    ns!("second", ["time": Numeric, "timezone": Str], 0, false, Int, clock::second),
    // `time.any(p1, …)`, `time_close.any(…)`: bound to their parameters at run
    // time, by type (`projection.rs`).
    ns!("time", ["timeframe": Printable], 1, true, Int, projection::time),
    ns!("time_close", ["timeframe": Printable], 1, true, Int, projection::time_close),
    // `timestamp(dateString)`, `timestamp([timezone, ]year, ...)`: the
    // compiler checks which.
    FunctionDef {
        schedule: Schedule::InPlace,
        ..ns!("timestamp", ["dateString": Printable], 1, true, Int, clock::timestamp)
    },
    FunctionDef {
        schedule: Schedule::InPlace,
        ..ns!("string", ["x": Element], 1, false, Str, clock::string)
    },
    FunctionDef {
        schedule: Schedule::InPlace,
        ..ns!("max_bars_back", ["var": Anything, "num": Numeric], 1, false, Void, clock::nothing)
    },
    ns!("timeframe.in_seconds", ["timeframe": Str], 0, false, Int, clock::in_seconds),
    ns!("timeframe.from_seconds", ["seconds": Numeric], 1, false, Str, clock::from_seconds),
    ns!("log.info", ["message": Printable, "arg": Printable], 1, true, Void, clock::log_info),
    ns!("log.warning", ["message": Printable, "arg": Printable], 1, true, Void, clock::log_warning),
    ns!("log.error", ["message": Printable, "arg": Printable], 1, true, Void, clock::log_error),
    // `alert.any(...)`: only on a realtime bar.
    ns!("alert", ["message": Printable, "freq": Str], 1, false, Void, clock::nothing),
    ns!("math.round_to_mintick", ["number": Numeric], 1, false, Float, math::round_to_mintick),
    // `matrix.new<T>` of a user-defined type: no element type.
    ns!("matrix.new", ["rows": Numeric, "columns": Numeric, "initial_value": Element], 0, false, Void, matrix::new),
    // `str.split` makes a string array.
    ns!("str.split", ["string": Str, "separator": Str], 2, false, ArrayOfStr, array::split),
    // `array.*` (DESIGN.md §1.8.6; `array.rs`). Constructors.
    ns!("array.new_float", ["size": Numeric, "initial_value": Numeric], 0, false, ArrayOfFloat, array::new_float),
    ns!("array.new_int", ["size": Numeric, "initial_value": Numeric], 0, false, ArrayOfInt, array::new_int),
    ns!("array.new_bool", ["size": Numeric, "initial_value": NumericOrBool], 0, false, ArrayOfBool, array::new_bool),
    ns!("array.new_string", ["size": Numeric, "initial_value": Str], 0, false, ArrayOfStr, array::new_string),
    ns!("array.new_color", ["size": Numeric, "initial_value": Color], 0, false, ArrayOfColor, array::new_color),
    ns!("array.new_label", ["size": Numeric, "initial_value": Label], 0, false, ArrayOfLabel, array::new_label),
    ns!("array.new_line", ["size": Numeric, "initial_value": Line], 0, false, ArrayOfLine, array::new_label),
    ns!("array.new_box", ["size": Numeric, "initial_value": Box], 0, false, ArrayOfBox, array::new_label),
    ns!("array.new_linefill", ["size": Numeric, "initial_value": Linefill], 0, false, ArrayOfLinefill, array::new_label),
    ns!("array.new_table", ["size": Numeric, "initial_value": Table], 0, false, ArrayOfTable, array::new_label),
    ns!("array.from", ["arg0": Element], 0, true, Void, array::from),
    // `array.new<T>` of a user-defined type (`pj`: no element type).
    ns!("array.new", ["size": Numeric, "initial_value": Element], 0, false, Void, array::new_any),
    ns!("array.__from_int", ["arg0": Element], 0, true, ArrayOfInt, array::from_int),
    // Queries.
    ns!("array.size", ["id": Array], 1, false, Int, array::size),
    ns!("array.get", ["id": Array, "index": Numeric], 2, false, Elem, array::get),
    ns!("array.first", ["id": Array], 1, false, Elem, array::first),
    ns!("array.last", ["id": Array], 1, false, Elem, array::last),
    ns!("array.includes", ["id": Array, "value": Element], 2, false, Bool, array::includes),
    ns!("array.indexof", ["id": Array, "value": Element], 2, false, Int, array::indexof),
    ns!("array.lastindexof", ["id": Array, "value": Element], 2, false, Int, array::lastindexof),
    ns!("array.sum", ["id": Array], 1, false, Float, array::sum),
    ns!("array.avg", ["id": Array], 1, false, Float, array::avg),
    ns!("array.max", ["id": Array, "nth": Numeric], 1, false, Elem, array::max),
    ns!("array.min", ["id": Array, "nth": Numeric], 1, false, Elem, array::min),
    ns!("array.join", ["id": Array, "separator": Str], 1, false, Str, array::join),
    ns!("array.copy", ["id": Array], 1, false, SameArray, array::copy),
    ns!("array.stdev", ["id": Array, "biased": NumericOrBool], 1, false, Float, array::stdev),
    ns!("array.variance", ["id": Array, "biased": NumericOrBool], 1, false, Float, array::variance),
    ns!("array.range", ["id": Array], 1, false, Float, array::range),
    ns!("array.median", ["id": Array], 1, false, Elem, array::median),
    ns!("array.mode", ["id": Array], 1, false, Elem, array::mode),
    ns!("array.percentrank", ["id": Array, "index": Numeric], 2, false, Float, array::percentrank),
    ns!(
        "array.percentile_nearest_rank",
        ["id": Array, "percentage": Numeric],
        2,
        false,
        Float,
        array::percentile_nearest_rank
    ),
    ns!(
        "array.percentile_linear_interpolation",
        ["id": Array, "percentage": Numeric],
        2,
        false,
        Float,
        array::percentile_linear_interpolation
    ),
    ns!(
        "array.covariance",
        ["id1": Array, "id2": Array, "biased": NumericOrBool],
        2,
        false,
        Float,
        array::covariance
    ),
    ns!("array.standardize", ["id": Array], 1, false, ArrayOfFloat, array::standardize),
    ns!("array.sort_indices", ["id": Array, "order": Numeric], 1, false, ArrayOfInt, array::sort_indices),
    ns!("array.binary_search", ["id": Array, "val": Element], 2, false, Int, array::binary_search),
    ns!(
        "array.binary_search_leftmost",
        ["id": Array, "val": Element],
        2,
        false,
        Int,
        array::binary_search_leftmost
    ),
    ns!(
        "array.binary_search_rightmost",
        ["id": Array, "val": Element],
        2,
        false,
        Int,
        array::binary_search_rightmost
    ),
    ns!("array.some", ["id": Array], 1, false, Bool, array::some),
    ns!("array.every", ["id": Array], 1, false, Bool, array::every),
    // Mutations.
    ns!("array.abs", ["id": Array], 1, false, SameArray, array::abs),
    ns!("array.push", ["id": Array, "value": Element], 2, false, Void, array::push),
    ns!("array.unshift", ["id": Array, "value": Element], 2, false, Void, array::unshift),
    ns!("array.pop", ["id": Array], 1, false, Elem, array::pop),
    ns!("array.shift", ["id": Array], 1, false, Elem, array::shift),
    ns!("array.set", ["id": Array, "index": Numeric, "value": Element], 3, false, Void, array::set),
    ns!("array.insert", ["id": Array, "index": Numeric, "value": Element], 3, false, Void, array::insert),
    ns!("array.remove", ["id": Array, "index": Numeric], 2, false, Elem, array::remove),
    ns!("array.clear", ["id": Array], 1, false, Void, array::clear),
    ns!("array.reverse", ["id": Array], 1, false, Void, array::reverse),
    ns!("array.sort", ["id": Array, "order": Numeric], 1, false, Void, array::sort),
    ns!("array.slice", ["id": Array, "index_from": Numeric, "index_to": Numeric], 1, false, SameArray, array::slice),
    ns!("array.concat", ["id1": Array, "id2": Array], 2, false, SameArray, array::concat),
    // `map.*` (DESIGN.md §1.8.6; `map.rs`). `map.new<K, V>` is written
    // `map.new('V', 'K')`: the compiler passes the type names.
    ns!("map.new", ["valueType": Str, "keyType": Str], 2, false, Void, map::new),
    ns!("map.size", ["id": Map], 1, false, Int, map::size),
    ns!("map.get", ["id": Map, "key": Element], 2, false, MapValue, map::get),
    ns!("map.contains", ["id": Map, "key": Element], 2, false, Bool, map::contains),
    ns!("map.keys", ["id": Map], 1, false, MapKeys, map::keys),
    ns!("map.values", ["id": Map], 1, false, MapValues, map::values),
    ns!("map.copy", ["id": Map], 1, false, SameArray, map::copy),
    ns!("map.put", ["id": Map, "key": Element, "value": Element], 3, false, MapValue, map::put),
    ns!("map.remove", ["id": Map, "key": Element], 2, false, MapValue, map::remove),
    ns!("map.clear", ["id": Map], 1, false, Void, map::clear),
    ns!("map.put_all", ["id": Map, "id2": Map], 2, false, Void, map::put_all),
    ns!(
        "array.fill",
        ["id": Array, "value": Element, "index_from": Numeric, "index_to": Numeric],
        2,
        false,
        Void,
        array::fill
    ),
    // `matrix.*` (DESIGN.md §1.8.6; `matrix.rs`). `matrix.new<T>` is
    // `matrix.new_T`, one constructor for every type (`sa`).
    ns!("matrix.new_float", ["rows": Numeric, "columns": Numeric, "initial_value": Numeric], 0, false, MatrixOfFloat, matrix::new),
    ns!("matrix.new_int", ["rows": Numeric, "columns": Numeric, "initial_value": Numeric], 0, false, MatrixOfInt, matrix::new),
    ns!("matrix.new_bool", ["rows": Numeric, "columns": Numeric, "initial_value": NumericOrBool], 0, false, MatrixOfBool, matrix::new),
    ns!("matrix.new_string", ["rows": Numeric, "columns": Numeric, "initial_value": Str], 0, false, MatrixOfStr, matrix::new),
    ns!("matrix.new_color", ["rows": Numeric, "columns": Numeric, "initial_value": Color], 0, false, MatrixOfColor, matrix::new),
    ns!("matrix.new_label", ["rows": Numeric, "columns": Numeric, "initial_value": Label], 0, false, MatrixOfLabel, matrix::new),
    ns!("matrix.new_line", ["rows": Numeric, "columns": Numeric, "initial_value": Line], 0, false, MatrixOfLine, matrix::new),
    ns!("matrix.new_box", ["rows": Numeric, "columns": Numeric, "initial_value": Box], 0, false, MatrixOfBox, matrix::new),
    ns!("matrix.new_linefill", ["rows": Numeric, "columns": Numeric, "initial_value": Linefill], 0, false, MatrixOfLinefill, matrix::new),
    ns!("matrix.new_table", ["rows": Numeric, "columns": Numeric, "initial_value": Table], 0, false, MatrixOfTable, matrix::new),
    ns!("matrix.get", ["id": Matrix, "row": Numeric, "column": Numeric], 3, false, Elem, matrix::get),
    ns!("matrix.set", ["id": Matrix, "row": Numeric, "column": Numeric, "value": Element], 4, false, Void, matrix::set),
    ns!("matrix.rows", ["id": Matrix], 1, false, Int, matrix::rows),
    ns!("matrix.columns", ["id": Matrix], 1, false, Int, matrix::columns),
    ns!("matrix.elements_count", ["id": Matrix], 1, false, Int, matrix::elements_count),
    ns!("matrix.row", ["id": Matrix, "row": Numeric], 2, false, MatrixLine, matrix::row),
    ns!("matrix.col", ["id": Matrix, "column": Numeric], 2, false, MatrixLine, matrix::col),
    ns!("matrix.remove_row", ["id": Matrix, "row": Numeric], 1, false, MatrixLine, matrix::remove_row),
    ns!("matrix.remove_col", ["id": Matrix, "column": Numeric], 1, false, MatrixLine, matrix::remove_col),
    ns!("matrix.add_row", ["id": Matrix, "row": Numeric, "array_id": Array], 1, false, Void, matrix::add_row),
    ns!("matrix.add_col", ["id": Matrix, "column": Numeric, "array_id": Array], 1, false, Void, matrix::add_col),
    ns!(
        "matrix.fill",
        ["id": Matrix, "value": Element, "from_row": Numeric, "to_row": Numeric, "from_column": Numeric, "to_column": Numeric],
        2,
        false,
        Void,
        matrix::fill
    ),
    ns!("matrix.copy", ["id": Matrix], 1, false, SameArray, matrix::copy),
    ns!("matrix.transpose", ["id": Matrix], 1, false, SameArray, matrix::transpose),
    ns!("matrix.reverse", ["id": Matrix], 1, false, Void, matrix::reverse),
    ns!("matrix.swap_rows", ["id": Matrix, "row1": Numeric, "row2": Numeric], 3, false, Void, matrix::swap_rows),
    ns!("matrix.swap_columns", ["id": Matrix, "column1": Numeric, "column2": Numeric], 3, false, Void, matrix::swap_columns),
    ns!("matrix.reshape", ["id": Matrix, "rows": Numeric, "columns": Numeric], 3, false, Void, matrix::reshape),
    ns!(
        "matrix.submatrix",
        ["id": Matrix, "from_row": Numeric, "to_row": Numeric, "from_column": Numeric, "to_column": Numeric],
        1,
        false,
        SameArray,
        matrix::submatrix
    ),
    ns!("matrix.concat", ["id1": Matrix, "id2": Matrix], 2, false, SameArray, matrix::concat),
    ns!("matrix.sum", ["id1": Matrix, "id2": MatrixOrNumeric], 2, false, SameArray, matrix::sum),
    ns!("matrix.diff", ["id1": Matrix, "id2": MatrixOrNumeric], 2, false, SameArray, matrix::diff),
    ns!("matrix.avg", ["id": Matrix], 1, false, Float, matrix::avg),
    ns!("matrix.max", ["id": Matrix], 1, false, Elem, matrix::max),
    ns!("matrix.min", ["id": Matrix], 1, false, Elem, matrix::min),
    ns!("matrix.trace", ["id": Matrix], 1, false, Elem, matrix::trace),
    ns!("matrix.det", ["id": Matrix], 1, false, Float, matrix::det),
    ns!("matrix.inv", ["id": Matrix], 1, false, SameArray, matrix::inv),
    ns!("matrix.rank", ["id": Matrix], 1, false, Int, matrix::rank),
    ns!("matrix.kron", ["id1": Matrix, "id2": Matrix], 2, false, SameArray, matrix::kron),
    ns!("matrix.mult", ["id1": Matrix, "id2": MatrixOrNumeric], 2, false, SameArray, matrix::mult),
    ns!("matrix.pow", ["id": Matrix, "power": Numeric], 2, false, SameArray, matrix::pow),
    ns!("matrix.median", ["id": Matrix], 1, false, Float, matrix::median),
    ns!("matrix.mode", ["id": Matrix], 1, false, Elem, matrix::mode),
    ns!("matrix.sort", ["id": Matrix, "column": Numeric, "order": Numeric], 1, false, Void, matrix::sort),
    ns!("matrix.eigenvalues", ["id": Matrix], 1, false, ArrayOfFloat, matrix::eigenvalues),
    ns!("matrix.eigenvectors", ["id": Matrix], 1, false, MatrixOfFloat, matrix::eigenvectors),
    ns!("matrix.pinv", ["id": Matrix], 1, false, MatrixOfFloat, matrix::pinv),
    ns!("matrix.is_square", ["id": Matrix], 1, false, Bool, matrix::is_square),
    ns!("matrix.is_zero", ["id": Matrix], 1, false, Bool, matrix::is_zero),
    ns!("matrix.is_binary", ["id": Matrix], 1, false, Bool, matrix::is_binary),
    ns!("matrix.is_symmetric", ["id": Matrix], 1, false, Bool, matrix::is_symmetric),
    ns!("matrix.is_antisymmetric", ["id": Matrix], 1, false, Bool, matrix::is_antisymmetric),
    ns!("matrix.is_diagonal", ["id": Matrix], 1, false, Bool, matrix::is_diagonal),
    ns!("matrix.is_antidiagonal", ["id": Matrix], 1, false, Bool, matrix::is_antidiagonal),
    ns!("matrix.is_identity", ["id": Matrix], 1, false, Bool, matrix::is_identity),
    ns!("matrix.is_triangular", ["id": Matrix], 1, false, Bool, matrix::is_triangular),
    ns!("matrix.is_stochastic", ["id": Matrix], 1, false, Bool, matrix::is_stochastic),
];

/// Whether the code generator knows the built-in's parameters (`Vm`) and
/// writes named arguments as positional ones; the others get an object.
pub fn takes_names(name: &str) -> bool {
    match name.split_once('.') {
        None => matches!(
            name,
            "alert"
                | "bool"
                | "color"
                | "float"
                | "int"
                | "label"
                | "max_bars_back"
                | "na"
                | "nz"
                | "string"
                | "year"
                | "month"
                | "weekofyear"
                | "dayofmonth"
                | "dayofweek"
                | "hour"
                | "minute"
                | "second"
        ),
        Some(("array" | "matrix", method)) => method.starts_with("new"),
        Some(("math", method)) => !matches!(method, "max" | "min" | "avg"),
        Some(("str", method)) => method != "format",
        Some((space, _)) => matches!(space, "color" | "ticker" | "timeframe" | "runtime"),
    }
}

/// Whether a built-in has an effect for dead-code removal
/// (`hasEffects`, `web/src/pine-unused.ts`): `plot`, and the array methods
/// that are not queries (`push`, `set`, `pop`, `sort`, `abs`, ...).
pub fn has_effect(name: &str) -> bool {
    if name == "plot"
        || name == "max_bars_back"
        || name.starts_with("timeframe.")
        || name.starts_with("ticker.")
        || name.starts_with("log.")
        || name.starts_with("input.")
        || name == "input"
        || name == "math.random"
        || name == "alert"
        || matches!(name, "time" | "time_close")
    {
        return true;
    }
    if let Some(m) = name.strip_prefix("matrix.") {
        return !(MATRIX_QUERIES.contains(&m) || m == "new" || m.starts_with("new_"));
    }
    if let Some(m) = name.strip_prefix("map.") {
        return !matches!(
            m,
            "get" | "size" | "contains" | "keys" | "values" | "copy" | "new"
        );
    }
    if Drawing::from_name(name).is_some() {
        return true;
    }
    match name.strip_prefix("array.") {
        Some(m) => !(ARRAY_QUERIES.contains(&m) || m == "new" || m.starts_with("new_")),
        None => false,
    }
}

/// `queries.matrix` of `web/src/pine-unused.ts`.
const MATRIX_QUERIES: &[&str] = &[
    "get",
    "rows",
    "columns",
    "elements_count",
    "row",
    "col",
    "submatrix",
    "copy",
    "det",
    "trace",
    "avg",
    "max",
    "min",
    "sum",
    "diff",
    "mult",
    "transpose",
];

/// `queries.array` of `web/src/pine-unused.ts`.
const ARRAY_QUERIES: &[&str] = &[
    "get",
    "size",
    "first",
    "last",
    "includes",
    "indexof",
    "lastindexof",
    "binary_search",
    "binary_search_leftmost",
    "binary_search_rightmost",
    "avg",
    "min",
    "max",
    "sum",
    "median",
    "mode",
    "range",
    "join",
    "stdev",
    "variance",
    "covariance",
    "percentrank",
    "percentile_linear_interpolation",
    "percentile_nearest_rank",
    "sort_indices",
    "copy",
    "slice",
    "from",
    "__from_int",
];

/// `color._stockTint(shade, transp, true)`: `color.new` of a constant shade
/// and transparency (`pine-booleans.ts`, DESIGN.md §4 T46).
pub static TINT_FOLDED: FunctionDef = ns!(
    "color.new",
    ["color": Color, "transp": Numeric],
    2,
    false,
    Color,
    color::tint_folded
);

/// A built-in function by its Pine name.
pub fn function(name: &str) -> Option<&'static FunctionDef> {
    FUNCTIONS.iter().find(|f| f.name == name)
}

/// The constant getters the transformer calls without parentheses
/// (`math.pi` is emitted `math.pi()`, in place).
pub fn math_constant(name: &str) -> Option<f64> {
    Some(match name {
        "math.pi" => std::f64::consts::PI,
        "math.e" => std::f64::consts::E,
        "math.phi" => 1.618033988749895,
        "math.rphi" => 0.6180339887498948,
        _ => return None,
    })
}

/// `color.*` constants as the v6 runtime returns them (upper case
/// `#RRGGBBAA`, DESIGN.md §1.8.5).
pub fn color_constant(name: &str) -> Option<&'static str> {
    Some(match name {
        "color.aqua" => "#00BCD4FF",
        "color.black" => "#363A45FF",
        "color.blue" => "#2962FFFF",
        "color.fuchsia" => "#E040FBFF",
        "color.gray" => "#787B86FF",
        "color.green" => "#4CAF50FF",
        "color.lime" => "#00E676FF",
        "color.maroon" => "#880E4FFF",
        "color.navy" => "#311B92FF",
        "color.olive" => "#808000FF",
        "color.orange" => "#FF9800FF",
        "color.purple" => "#9C27B0FF",
        "color.red" => "#F23645FF",
        "color.silver" => "#B2B5BEFF",
        "color.teal" => "#089981FF",
        "color.white" => "#FFFFFFFF",
        "color.yellow" => "#FDD835FF",
        _ => return None,
    })
}

/// `format.*`.
pub fn format_constant(name: &str) -> Option<&'static str> {
    Some(match name {
        "format.inherit" => "inherit",
        "format.price" => "price",
        "format.volume" => "volume",
        "format.percent" => "percent",
        "format.mintick" => "mintick",
        _ => return None,
    })
}
