// SPDX-License-Identifier: AGPL-3.0-only

//! The interpreter and the bar loop (DESIGN.md §1.2, §2.4).

use crate::bars::BarData;
use crate::ir::{Body, CallSite, Expr, Program, Step, StmtKind};
use crate::ops::{self, BinOp};
use crate::plots::PlotStore;
use crate::value::Value;

/// A built-in's implementation: the run state, the call site, the argument
/// values (one per entry of `CallSite::params`).
pub type BuiltinFn = fn(&mut State, &CallSite, &[Value]) -> Result<Value, RunError>;

/// A runtime error with the text the JavaScript engine reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunError {
    pub message: String,
}

impl RunError {
    pub fn new(message: impl Into<String>) -> RunError {
        RunError {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// The longest string `+` may build in v6 (`stockCheckStringLength`).
pub const MAX_STRING_LENGTH: usize = 40960;

/// What built-ins see and change: the bars, the current bar, the outputs.
#[derive(Debug, Default)]
pub struct State {
    pub bars: BarData,
    pub idx: usize,
    pub plots: PlotStore,
}

impl State {
    pub fn new(bars: BarData) -> State {
        State {
            bars,
            idx: 0,
            plots: PlotStore::default(),
        }
    }

    /// The current bar's open time.
    pub fn time(&self) -> f64 {
        self.bars.bars[self.idx].time
    }
}

/// One run of a program over the bars.
pub struct Vm<'p> {
    program: &'p Program,
    pub state: State,
    slots: Vec<Value>,
    temps: Vec<Value>,
}

impl<'p> Vm<'p> {
    pub fn new(program: &'p Program, bars: BarData) -> Vm<'p> {
        Vm {
            program,
            state: State::new(bars),
            slots: vec![Value::NA; program.slots.len()],
            temps: vec![Value::Undef; program.temps as usize],
        }
    }

    /// Runs every bar, first to last.
    pub fn run(&mut self) -> Result<(), RunError> {
        for idx in 0..self.state.bars.len() {
            self.state.idx = idx;
            self.exec(&self.program.main)?;
        }
        Ok(())
    }

    fn exec(&mut self, body: &'p Body) -> Result<(), RunError> {
        for stmt in &body.stmts {
            for step in &stmt.prelude {
                let Step::Temp { id, expr } = step;
                let value = self.eval(expr)?;
                self.temps[*id as usize] = value;
            }
            match &stmt.kind {
                StmtKind::Init { slot, value } | StmtKind::Set { slot, value } => {
                    let value = self.eval(value)?;
                    self.slots[*slot as usize] = value;
                }
                StmtKind::Expr(expr) => {
                    self.eval(expr)?;
                }
            }
        }
        Ok(())
    }

    fn eval(&mut self, expr: &'p Expr) -> Result<Value, RunError> {
        Ok(match expr {
            Expr::Const(v) => v.clone(),
            Expr::Temp(id) => self.temps[*id as usize].clone(),
            Expr::Slot(slot) => self.slots[*slot as usize].clone(),
            Expr::Series(series) => Value::Num(self.state.bars.series(*series, self.state.idx)),
            Expr::BarState(state) => Value::Bool(self.state.bars.bar_state(*state, self.state.idx)),
            Expr::Unary { op, arg } => {
                let a = self.eval(arg)?;
                ops::unary(*op, &a)
            }
            Expr::Binary { op, left, right } => {
                let a = self.eval(left)?;
                let b = self.eval(right)?;
                let value = ops::binary(*op, &a, &b);
                if *op == BinOp::Add {
                    self.check_string_length(&value)?;
                }
                value
            }
            Expr::Logical { and, left, right } => {
                let a = self.eval(left)?;
                if a.truthy() != *and {
                    a
                } else {
                    self.eval(right)?
                }
            }
            Expr::Cond {
                test,
                then,
                otherwise,
            } => {
                if self.eval(test)?.truthy() {
                    self.eval(then)?
                } else {
                    self.eval(otherwise)?
                }
            }
            Expr::Call { f, site, args } => {
                let mut values = Vec::with_capacity(args.len());
                for arg in args {
                    values.push(self.eval(arg)?);
                }
                f(
                    &mut self.state,
                    &self.program.sites[*site as usize],
                    &values,
                )?
            }
        })
    }

    /// `$.stockCheckStringLength` (`web/pine-execution-build.ts:563-568`,
    /// §4 T15).
    fn check_string_length(&self, value: &Value) -> Result<(), RunError> {
        if let Value::Str(s) = value {
            let length = s.utf16_len();
            if length > MAX_STRING_LENGTH {
                return Err(RunError::new(format!(
                    "Error on bar {}: String is too long {length}, max allowed length is {MAX_STRING_LENGTH}.",
                    self.state.idx
                )));
            }
        }
        Ok(())
    }

    pub fn into_state(self) -> State {
        self.state
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bars::Bar;
    use crate::ir::{SlotInfo, Stmt};

    fn one_bar() -> BarData {
        BarData::new(vec![Bar {
            time: 0.0,
            close_time: 1.0,
            open: 1.0,
            high: 1.0,
            low: 1.0,
            close: 1.0,
            volume: 1.0,
        }])
    }

    #[test]
    fn string_length_limit() {
        let long = "a".repeat(MAX_STRING_LENGTH);
        let program = Program {
            main: Body {
                stmts: vec![
                    Stmt {
                        prelude: vec![],
                        kind: StmtKind::Init {
                            slot: 0,
                            value: Expr::Const(Value::str(&long)),
                        },
                        line: 3,
                    },
                    Stmt {
                        prelude: vec![],
                        kind: StmtKind::Set {
                            slot: 0,
                            value: Expr::Binary {
                                op: BinOp::Add,
                                left: Box::new(Expr::Slot(0)),
                                right: Box::new(Expr::Const(Value::str("é"))),
                            },
                        },
                        line: 4,
                    },
                ],
            },
            slots: vec![SlotInfo {
                name: "glb1_s".into(),
            }],
            ..Program::default()
        };
        let mut vm = Vm::new(&program, one_bar());
        let err = vm.run().unwrap_err();
        assert_eq!(
            err.message,
            "Error on bar 0: String is too long 40961, max allowed length is 40960."
        );
    }

    #[test]
    fn logical_operators_return_operands() {
        let program = Program::default();
        let mut vm = Vm::new(&program, one_bar());
        let and = Expr::Logical {
            and: true,
            left: Box::new(Expr::Const(Value::NA)),
            right: Box::new(Expr::Const(Value::Bool(true))),
        };
        assert!(matches!(vm.eval(&and).unwrap(), Value::Num(n) if n.is_nan()));
        let or = Expr::Logical {
            and: false,
            left: Box::new(Expr::Const(Value::str(""))),
            right: Box::new(Expr::Const(Value::Num(2.0))),
        };
        assert!(matches!(vm.eval(&or).unwrap(), Value::Num(n) if n == 2.0));
    }
}
