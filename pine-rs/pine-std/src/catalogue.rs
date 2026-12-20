// SPDX-License-Identifier: AGPL-3.0-only

//! The catalogue of built-ins (DESIGN.md §2.2): for each, its parameters,
//! the static types it accepts and returns, how the transformer schedules
//! it (hoisted into the statement's prelude or evaluated in place) and its
//! implementation.

use pine_vm::BuiltinFn;

use crate::{core, math};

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
}

impl Ty {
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
}

pub struct FunctionDef {
    pub name: &'static str,
    pub params: &'static [&'static str],
    pub min_args: usize,
    /// The last parameter repeats (`math.max(number0, number1, ...)`).
    pub variadic: bool,
    pub accepts: Accepts,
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
            returns: Returns::$ret,
            schedule: Schedule::$sched,
            f: $f,
        }
    };
}

static FUNCTIONS: &[FunctionDef] = &[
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
        2,
        true,
        Numeric,
        Numeric,
        Hoisted,
        math::max
    ),
    def!(
        "math.min",
        ["number0", "number1"],
        2,
        true,
        Numeric,
        Numeric,
        Hoisted,
        math::min
    ),
    def!(
        "math.avg",
        ["number0", "number1"],
        2,
        true,
        Numeric,
        Float,
        Hoisted,
        math::avg
    ),
];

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
