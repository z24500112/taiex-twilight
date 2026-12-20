// SPDX-License-Identifier: AGPL-3.0-only

//! The program the VM runs (DESIGN.md §2.4): fully resolved, with the
//! evaluation schedule of the generated JavaScript explicit. Each statement
//! has a prelude of hoisted steps (`const temp_N = ns.f(...)`), run in order
//! before the statement; calls inside lazy operands stay in the expression
//! tree.

use std::fmt::{self, Write as _};
use std::rc::Rc;

use crate::bars::{BarState, BuiltinSeries};
use crate::interp::BuiltinFn;
use crate::ops::{BinOp, UnOp};
use crate::value::Value;

pub type SlotId = u32;
pub type TempId = u32;
pub type SiteId = u32;

/// A compiled script.
#[derive(Debug, Default)]
pub struct Program {
    pub main: Body,
    /// Global variable slots (`$.let.glb1_x`), in declaration order.
    pub slots: Vec<SlotInfo>,
    /// Built-in call sites, in source order.
    pub sites: Vec<CallSite>,
    /// Number of hoisted temporaries.
    pub temps: u32,
    /// The script's declaration (`indicator(...)`), folded.
    pub decl: Declaration,
    /// The plots the budget counts (`pinePlotCount`, `web/src/pine-plot-budget.ts`):
    /// one per written `plot()`, two when its colour is not a constant.
    pub plot_count: u32,
}

#[derive(Debug, Clone)]
pub struct SlotInfo {
    /// PineTS's storage name (`glb1_x`).
    pub name: String,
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
}

/// `indicator(...)`'s arguments after binding and folding.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Declaration {
    pub title: Option<String>,
    pub shorttitle: Option<String>,
    pub overlay: Option<bool>,
    /// `format.*`'s value (`"price"`, ...).
    pub format: Option<String>,
    pub precision: Option<f64>,
}

#[derive(Debug, Default)]
pub struct Body {
    pub stmts: Vec<Stmt>,
}

#[derive(Debug)]
pub struct Stmt {
    pub prelude: Vec<Step>,
    pub kind: StmtKind,
    pub line: u32,
}

/// A hoisted step (DESIGN.md §1.5 rule 1).
#[derive(Debug)]
pub enum Step {
    /// `const temp_N = <call>`.
    Temp { id: TempId, expr: Expr },
}

#[derive(Debug)]
pub enum StmtKind {
    /// `$.let.x = $.init($.let.x, value)`
    Init { slot: SlotId, value: Expr },
    /// `$.set($.let.x, value)` (`:=` and compound assignments)
    Set { slot: SlotId, value: Expr },
    /// An expression evaluated for its effect (a hoisted plot call leaves
    /// only its temporary here).
    Expr(Expr),
}

#[derive(Debug)]
pub enum Expr {
    Const(Value),
    /// A hoisted temporary of this statement's prelude.
    Temp(TempId),
    /// `$.get($.let.x, 0)`
    Slot(SlotId),
    /// `$.get(close, 0)`, `bar_index`, `time`, ...
    Series(BuiltinSeries),
    /// `barstate.*`
    BarState(BarState),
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
}

impl Program {
    /// A readable dump of the IR (the statements, their hoisted steps and
    /// the call-site ids), comparable with the generated JavaScript
    /// (DESIGN.md §3, L3).
    pub fn dump(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "declaration {:?}", self.decl);
        for stmt in &self.main.stmts {
            for step in &stmt.prelude {
                let Step::Temp { id, expr } = step;
                let _ = writeln!(out, "  temp_{id} = {}", ExprDump(expr, self));
            }
            let text = match &stmt.kind {
                StmtKind::Init { slot, value } => {
                    format!(
                        "init {} = {}",
                        self.slots[*slot as usize].name,
                        ExprDump(value, self)
                    )
                }
                StmtKind::Set { slot, value } => {
                    format!(
                        "set {} = {}",
                        self.slots[*slot as usize].name,
                        ExprDump(value, self)
                    )
                }
                StmtKind::Expr(e) => format!("expr {}", ExprDump(e, self)),
            };
            let _ = writeln!(out, "{:>4}: {text}", stmt.line);
        }
        out
    }

    /// The hoisted built-in calls in execution order (`math.max`,
    /// `plot`, ...): the L3 schedule the comparison harness checks against
    /// the generated JavaScript's `const temp_N = ns.f(...)` lines.
    pub fn hoisted_calls(&self) -> Vec<String> {
        let mut out = Vec::new();
        for stmt in &self.main.stmts {
            for step in &stmt.prelude {
                let Step::Temp { expr, .. } = step;
                if let Expr::Call { site, .. } = expr {
                    out.push(self.sites[*site as usize].name.to_string());
                }
            }
        }
        out
    }
}

struct ExprDump<'a>(&'a Expr, &'a Program);

impl fmt::Display for ExprDump<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let p = self.1;
        match self.0 {
            Expr::Const(Value::Str(s)) => write!(f, "{s:?}"),
            Expr::Const(v) => write!(f, "{v}"),
            Expr::Temp(id) => write!(f, "temp_{id}"),
            Expr::Slot(slot) => write!(f, "{}", p.slots[*slot as usize].name),
            Expr::Series(s) => write!(f, "{}", s.name()),
            Expr::BarState(s) => write!(f, "barstate.{}", s.name()),
            Expr::Unary { op, arg } => write!(f, "{}({})", op.name(), ExprDump(arg, p)),
            Expr::Binary { op, left, right } => write!(
                f,
                "({} {} {})",
                ExprDump(left, p),
                op.name(),
                ExprDump(right, p)
            ),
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
        }
    }
}
