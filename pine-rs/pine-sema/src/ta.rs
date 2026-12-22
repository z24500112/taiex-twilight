// SPDX-License-Identifier: AGPL-3.0-only

//! Calls of the stateful built-ins (`ta.*`, `fixnan`; DESIGN.md §1.7,
//! §2.7, M2 phase 6).
//!
//! The generated JavaScript (probes with `tools/dump-transpiled.mjs`):
//!
//! ```text
//! const p1 = ta.param(close, 1, 'p1');          // close[1]: a view of the series
//! const p2 = ta.param(3, undefined, 'p2');      // a value: a record
//! const temp_1 = ta.sma(p1, p2, "_ta0");        // in a function: $$.id + "_ta0"
//! ```
//!
//! Named arguments are moved to their parameter; the call is hoisted like
//! any namespace call (in place inside a lazy operand, with its
//! `ta.param`s); its state is per call path and site (the running frame's
//! state `state`). A variable, a parameter or a price series is passed as
//! the series itself (`ta.param($.let.glb1_x, 1)`, no entry capture inside
//! functions); anything else is a record of its value. In the lazy
//! operands of a function's own `return` (walked twice, §4 T84) a
//! parameter or a price series is `ta.param($.get(x, 0), k)`: a record of
//! its current value. `fixnan(x)` takes a `$.param` argument and is
//! evaluated in place (`fixnan(p24, "fixnan#0")`).

use pine_std::ta::{Kind, Returns, Shape, TaDef};
use pine_std::Ty;
use pine_syntax::ast::{self, ExprKind};
use pine_vm::ir::{Expr, Offset, SlotKind, Step, TaArg, TaSource};
use pine_vm::store::FULL_HISTORY;
use pine_vm::{BuiltinSeries, Value};

use crate::lower::{literal_offset, unsupported, ArgParam, Binding, Cx, Lowered};
use crate::order::node_id;
use crate::CompileError;

/// The price series a `ta.*` call may take as a series (`ta.param(close)`).
/// `time` is a `TimeHelper` and the right edge's series are computed:
/// refused.
fn price_series(series: BuiltinSeries) -> bool {
    !matches!(
        series,
        BuiltinSeries::Time
            | BuiltinSeries::TimeClose
            | BuiltinSeries::LastBarIndex
            | BuiltinSeries::LastBarTime
    )
}

impl crate::lower::Lowering {
    /// The state of a new stateful site: in the function being lowered (one
    /// per call path at run time), else in the script body.
    fn new_ta_state(&mut self) -> u32 {
        match self.funcs.current {
            Some(f) => {
                let n = &mut self.funcs.ta_states[f as usize];
                *n += 1;
                *n - 1
            }
            None => {
                self.ta_states += 1;
                self.ta_states - 1
            }
        }
    }

    /// A built-in variable written without parentheses (`ta.tr`, `ta.obv`,
    /// `ta.accdist`): `ta.accdist()` in place, whose state is the script's
    /// one key (`"accdist"`, `"vwap_0"`), shared by every site and path
    /// (§4 T27). Written as an argument itself it is hoisted with the
    /// site's key (`const temp_1 = ta.accdist("_ta0")`, even in a lazy
    /// operand): a state of its own (`ta.obv` ignores the key). Inside an
    /// argument's expression a keyed one is refused (whether the enclosing
    /// walk hoists it is not modelled).
    pub(crate) fn ta_getter(
        &mut self,
        def: &'static TaDef,
        pos: ast::Pos,
    ) -> Result<Lowered, CompileError> {
        if def.getter == Some(true) && def.name != "ta.obv" && self.in_param > 0 {
            return Err(unsupported(
                format!("{} inside an argument's expression", def.name),
                pos,
            ));
        }
        self.ta_getter_with(def, pos, false)
    }

    /// A built-in variable written as an argument itself: hoisted. The
    /// transformer hoists it out of every block, IIFE and function body to
    /// the script body's statement that encloses it (probe: `f(x) =>
    /// ta.sma(ta.accdist, 2)` has `const temp = ta.accdist("_ta3")` before
    /// `function f`), so a stateful one runs there on every bar: refused
    /// anywhere else than in a statement of the script body (phase-6
    /// fuzzer `seed 61` script 145, §4 T113).
    pub(crate) fn ta_getter_argument(
        &mut self,
        def: &'static TaDef,
        pos: ast::Pos,
        origin: usize,
    ) -> Result<Lowered, CompileError> {
        if def.getter == Some(true) && self.funcs.current.is_some() {
            // Ahead of the function's declaration, on every bar; its
            // state is the script body's (one per written site).
            let Some(&at) = self.function_positions.last() else {
                return Err(unsupported(
                    format!("{} as an argument inside a function", def.name),
                    pos,
                ));
            };
            let (call, ty) = self.ta_getter_main(def, pos);
            let id = self.new_temp();
            self.function_hoists
                .entry(at)
                .or_default()
                .push(Step::Temp { id, expr: call });
            return Ok((Expr::Temp(id), ty));
        }
        if def.getter == Some(true) && self.scopes.len() > 1 {
            // Ahead of the script body's statement that encloses the block.
            let (call, ty) = self.ta_getter_with(def, pos, true)?;
            let id = self.new_temp();
            self.main_hoists.push(Step::Temp { id, expr: call });
            return Ok((Expr::Temp(id), ty));
        }
        let (call, ty) = self.ta_getter_with(def, pos, true)?;
        Ok((Expr::Temp(self.temp(call, origin)), ty))
    }

    /// A keyed built-in variable whose state is the script body's (hoisted
    /// out of a function body, §4 T113); `ta.obv` keeps its single state.
    fn ta_getter_main(&mut self, def: &'static TaDef, pos: ast::Pos) -> Lowered {
        let site = self.site(def.name, String::new(), Vec::new(), pos.line);
        let state = if def.name == "ta.obv" {
            let next = self.ta_states;
            let state = *self.shared_ta.entry(def.name).or_insert(next);
            if state == next {
                self.ta_states += 1;
            }
            state
        } else {
            self.ta_states += 1;
            self.ta_states - 1
        };
        (
            Expr::Ta {
                f: def.f,
                site,
                state,
                main: true,
                args: Vec::new(),
            },
            def.result_type(&[]),
        )
    }

    fn ta_getter_with(
        &mut self,
        def: &'static TaDef,
        pos: ast::Pos,
        keyed: bool,
    ) -> Result<Lowered, CompileError> {
        let site = self.site(def.name, String::new(), Vec::new(), pos.line);
        let shared = def.getter == Some(true) && (!keyed || def.name == "ta.obv");
        let (state, main) = match def.getter {
            _ if !shared => (self.new_ta_state(), false),
            Some(true) => {
                let next = self.ta_states;
                let state = *self.shared_ta.entry(def.name).or_insert(next);
                if state == next {
                    self.ta_states += 1;
                }
                (state, true)
            }
            Some(false) => (self.new_ta_state(), false),
            None => return Err(unsupported(format!("{} as a variable", def.name), pos)),
        };
        Ok((
            Expr::Ta {
                f: def.f,
                site,
                state,
                main,
                args: Vec::new(),
            },
            def.result_type(&[]),
        ))
    }

    /// A call of a stateful built-in.
    pub(crate) fn ta_call(
        &mut self,
        e: &ast::Expr,
        def: &'static TaDef,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Lowered, CompileError> {
        if matches!(def.returns, Returns::Tuple(_)) || def.name == "ta.vwap" && args.len() == 3 {
            return Err(unsupported(
                format!("the tuple of {}() outside a tuple declaration", def.name),
                e.pos,
            ));
        }
        self.ta_call_any(e, def, args, cx)
    }

    /// `[a, b, c] = ta.macd(...)`: the call (`$.toTuple(temp, 3)` follows)
    /// and its arity.
    pub(crate) fn ta_tuple_call(
        &mut self,
        e: &ast::Expr,
        def: &'static TaDef,
        args: &[ast::Arg],
    ) -> Result<(Expr, usize), CompileError> {
        let n = match def.returns {
            Returns::Tuple(n) => n,
            // `ta.vwap(source, anchor, stdev_mult)`: the bands.
            _ if def.name == "ta.vwap" && args.len() == 3 => 3,
            _ => return Err(unsupported(format!("a tuple from {}()", def.name), e.pos)),
        };
        let (expr, _) = self.ta_call_any(e, def, args, Cx::STATEMENT)?;
        Ok((expr, n))
    }

    fn ta_call_any(
        &mut self,
        e: &ast::Expr,
        def: &'static TaDef,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Lowered, CompileError> {
        let pos = e.pos;
        let name = def.name;
        // `ta.vwap()` with parentheses needs its source (CE10165): refused.
        if def.getter.is_some() && def.params.is_empty() || def.name == "ta.vwap" && args.is_empty()
        {
            return Err(unsupported(format!("{name}() with parentheses"), pos));
        }
        if cx.native {
            return Err(unsupported(format!("{name}() in a loop header"), pos));
        }
        // Bind the arguments to the parameters: positional ones first, the
        // named ones moved to their parameter.
        let mut bound: Vec<Option<&ast::Arg>> = vec![None; def.params.len()];
        let mut positional = 0;
        for a in args {
            match &a.name {
                None => {
                    if positional >= def.params.len() || bound[positional].is_some() {
                        return Err(unsupported(
                            format!("{name}() with {} arguments", args.len()),
                            pos,
                        ));
                    }
                    bound[positional] = Some(a);
                    positional += 1;
                }
                Some(n) => {
                    let Some(i) = def.params.iter().position(|p| *p == n.text) else {
                        return Err(unsupported(
                            format!("the argument \"{}\" of {name}()", n.text),
                            a.start,
                        ));
                    };
                    if bound[i].is_some() {
                        return Err(unsupported(
                            format!("the argument \"{}\" of {name}() twice", n.text),
                            a.start,
                        ));
                    }
                    bound[i] = Some(a);
                }
            }
        }
        // `ta.highest(length)`: the chart's high (low) series.
        let implicit = match def.shape {
            Shape::Extreme(series) if args.len() == 1 && args[0].name.is_none() => {
                bound = vec![None, Some(&args[0])];
                Some(series)
            }
            // `ta.pivothigh(left, right)`: the chart's high (low).
            Shape::Pivot(series) if args.len() == 2 && args.iter().all(|a| a.name.is_none()) => {
                bound = vec![None, Some(&args[0]), Some(&args[1])];
                Some(series)
            }
            _ => None,
        };
        let count = bound.iter().rposition(Option::is_some).map_or(0, |i| i + 1);
        if bound[..count]
            .iter()
            .enumerate()
            .any(|(i, b)| b.is_none() && !(i == 0 && implicit.is_some()))
            || count < def.min_args
        {
            return Err(unsupported(
                format!("{name}() without all its arguments"),
                pos,
            ));
        }
        if def.shape == Shape::Momentum {
            self.momentum_checks(def, &bound[..count], pos)?;
        }
        // `ta.rsi`/`ta.rci`: a simple int length (CE10123, §4 T122).
        if name == "ta.rsi" || name == "ta.rci" {
            if let Some(Some(length)) = bound.get(1) {
                let ok = match self.js_type(&length.value) {
                    Some(Ty::Na) => true,
                    Some(Ty::Int) => self.is_const_js(&length.value),
                    _ => false,
                };
                if !ok {
                    return Err(unsupported(
                        format!("{name}() with a length that is not a constant int"),
                        length.start,
                    ));
                }
            }
        }
        let mut lowered = Vec::with_capacity(count);
        let mut types = Vec::with_capacity(count);
        for (i, b) in bound[..count].iter().enumerate() {
            let (arg, ty) = match (b, implicit) {
                (None, Some(series)) => (
                    TaArg {
                        source: TaSource::Series(series),
                        offset: 0.0,
                        dynamic: None,
                    },
                    Ty::Float,
                ),
                (Some(a), _) => {
                    if crate::func::logical_history_operand(&a.value) {
                        return Err(unsupported(
                            "a history reference as an operand of an argument's `and`/`or`",
                            a.start,
                        ));
                    }
                    let full = def.history.contains(&i);
                    if def.shape == Shape::Fixnan {
                        self.fixnan_argument(&a.value, cx)?
                    } else {
                        self.ta_argument(&a.value, cx, full)?
                    }
                }
                (None, None) => unreachable!("checked above"),
            };
            let accepted = match def.kinds[i] {
                Kind::Series | Kind::Number => ty.is_numeric(),
                Kind::SeriesOrBool => ty.is_numeric() || ty == Ty::Bool,
                Kind::Bool => ty == Ty::Bool,
            };
            if !accepted {
                return Err(unsupported(
                    format!("{name}() of a {} value", ty.name()),
                    b.map_or(pos, |a| a.start),
                ));
            }
            // The momentum length is an int for the type checker too.
            if def.shape == Shape::Momentum && i == 1 && !matches!(ty, Ty::Int | Ty::Na) {
                return Err(unsupported(
                    format!("{name}() with a {} length", ty.name()),
                    b.map_or(pos, |a| a.start),
                ));
            }
            lowered.push(arg);
            types.push(ty);
        }
        // `$stockCallFrame(frame, true)` of `ta.roc` on a price written as
        // is (`_stockRocPrice`, `web/src/pine-booleans.ts:400`).
        let direct_price = name == "ta.roc"
            && matches!(
                bound.first().copied().flatten().map(|a| &a.value.pinets_node().kind),
                Some(ExprKind::Ident { name: n, .. })
                    if matches!(n.as_str(), "open" | "high" | "low" | "close" | "volume")
                        && self.lookup(n).is_none()
            );
        let params = def.params[..count].to_vec();
        let site = self.site(
            name,
            if direct_price { "price" } else { "" }.to_string(),
            params,
            pos.line,
        );
        if def.framed {
            let frame = self.source_frame(pos.line);
            self.sites[site as usize].frame = Some(frame);
        }
        let state = self.new_ta_state();
        let ty = def.result_type(&types);
        let call = Expr::Ta {
            f: def.f,
            site,
            state,
            main: false,
            args: lowered,
        };
        if cx.lazy || def.shape == Shape::Fixnan {
            Ok((call, ty))
        } else {
            Ok((Expr::Temp(self.temp(call, node_id(e))), ty))
        }
    }

    /// `validateMomentum` (`web/src/pine-booleans.ts:376-402`): the source
    /// typed float, int or na (bool too for `ta.change`), the length int or
    /// na, else CE10123; refused unless the type checker's types are known
    /// to pass.
    fn momentum_checks(
        &self,
        def: &TaDef,
        bound: &[Option<&ast::Arg>],
        pos: ast::Pos,
    ) -> Result<(), CompileError> {
        if let Some(Some(source)) = bound.first() {
            // An untyped source is not checked.
            let ok = match self.js_type(&source.value) {
                None | Some(Ty::Int | Ty::Float | Ty::Na) => true,
                Some(Ty::Bool) => def.name == "ta.change",
                _ => false,
            };
            if !ok {
                return Err(unsupported(
                    format!("the source of {}() as the type checker types it", def.name),
                    source.start,
                ));
            }
        }
        if let Some(Some(length)) = bound.get(1) {
            if !matches!(self.js_type(&length.value), None | Some(Ty::Int | Ty::Na)) {
                return Err(unsupported(
                    format!("the length of {}() as the type checker types it", def.name),
                    length.start,
                ));
            }
        }
        let _ = pos;
        Ok(())
    }

    /// `fixnan(x)`'s argument: `$.param(x, undefined, 'pN')`, a value.
    fn fixnan_argument(&mut self, a: &ast::Expr, cx: Cx) -> Result<(TaArg, Ty), CompileError> {
        let (v, ty) = self.ordered_argument(a, cx, ArgParam::Dollar)?;
        let v = if cx.lazy || matches!(v, Expr::Const(_) | Expr::Temp(_) | Expr::Call { .. }) {
            v
        } else {
            Expr::Temp(self.temp(v, node_id(a)))
        };
        Ok((
            TaArg {
                source: TaSource::Value(Box::new(v)),
                offset: 0.0,
                dynamic: None,
            },
            ty,
        ))
    }

    /// `ta.param(x, n, 'pN')` of an argument: the series itself for a
    /// variable, a parameter or a price series (`x[k]`: a view `k` back),
    /// else a record of the value. `full`: the built-in reads the
    /// argument's history.
    fn ta_argument(
        &mut self,
        a: &ast::Expr,
        cx: Cx,
        full: bool,
    ) -> Result<(TaArg, Ty), CompileError> {
        let node = a.pinets_node();
        // `ta.sma(ta.obv, 3)`: `const temp = ta.obv("_ta0")`, passed as is.
        if let ExprKind::Member { .. } = &node.kind {
            if let Some(def) = crate::lower::callee_name(node)
                .and_then(|n| pine_std::ta::function(&n))
                .filter(|d| d.getter.is_some())
            {
                let (value, ty) = self.ta_getter_argument(def, a.pos, node_id(node))?;
                return Ok((
                    TaArg {
                        source: TaSource::Value(Box::new(value)),
                        offset: 0.0,
                        dynamic: None,
                    },
                    ty,
                ));
            }
        }
        // The name and the literal offset of `x` / `x[k]`.
        let named = match &node.kind {
            ExprKind::Ident { name, .. } if name != "na" => Some((name.clone(), 0.0, None)),
            ExprKind::Index { object, index } => match &object.pinets_node().kind {
                ExprKind::Ident { name, .. } if name != "na" => {
                    let limit = if crate::lower::PRICE_SERIES.contains(&name.as_str())
                        && self.lookup(name).is_none()
                    {
                        10000
                    } else {
                        5000
                    };
                    // A computed offset: `$.stockHistoryOffset(...)` hoisted
                    // apart (§4 T114).
                    match literal_offset(index, limit) {
                        Some(k) => Some((name.clone(), k, None)),
                        None => Some((name.clone(), 0.0, Some((&**index, limit)))),
                    }
                }
                _ => None,
            },
            _ => None,
        };
        // §4 T84: in the lazy operands of a function's own `return`, a
        // parameter or a price series is a record of its current value.
        let twice = cx.lazy && self.funcs.return_expr;
        if let Some((name, k, computed)) = named {
            let dynamic = match computed {
                None => None,
                Some((index, limit)) => {
                    let local = matches!(self.lookup(&name), Some(Binding::Local { .. }));
                    if twice || local || self.no_records {
                        return Err(unsupported(
                            "a computed history offset in a ta argument",
                            index.pos,
                        ));
                    }
                    let (offset, _) = self.offset(index, limit, a.pos.line, cx)?;
                    Some(offset)
                }
            };
            let need = |k: f64| {
                if full {
                    FULL_HISTORY
                } else if dynamic.is_some() {
                    pine_vm::ir::DYNAMIC_HISTORY
                } else {
                    k as u32
                }
            };
            match self.lookup(&name).cloned() {
                Some(Binding::Slot { slot, ty, .. }) => {
                    if self.destroyed_slots.contains(&slot) {
                        return Err(unsupported(
                            "a ta argument of a variable that is never created",
                            a.pos,
                        ));
                    }
                    if twice && self.is_parameter(slot) {
                        let value = Expr::Read {
                            slot,
                            offset: Offset::Const(0.0),
                        };
                        return Ok((self.ta_record(value, k, full), ty));
                    }
                    self.need_history(slot, need(k));
                    return Ok((
                        TaArg {
                            source: TaSource::Slot(slot),
                            offset: k,
                            dynamic,
                        },
                        ty,
                    ));
                }
                Some(Binding::Local { local, ty, .. }) => {
                    return Ok((self.ta_record(Expr::Local(local), k, full), ty));
                }
                None => {
                    if let Some(series) = BuiltinSeries::from_name(&name) {
                        if !price_series(series) {
                            return Err(unsupported(format!("{name} as a ta argument"), a.pos));
                        }
                        let ty = if series.is_int() { Ty::Int } else { Ty::Float };
                        if twice {
                            let value = Expr::Series {
                                series,
                                offset: Offset::Const(0.0),
                            };
                            return Ok((self.ta_record(value, k, full), ty));
                        }
                        return Ok((
                            TaArg {
                                source: TaSource::Series(series),
                                offset: k,
                                dynamic,
                            },
                            ty,
                        ));
                    }
                    return Err(unsupported(format!("the name \"{name}\""), a.pos));
                }
            }
        }
        // `(1.5)[k]`, `(true)[k]`: `ta.param(1.5, k)`, a record of the literal
        // (§4 T58, T114; phase-6 fuzzer `seed 6` script 43).
        if let ExprKind::Index { object, index } = &node.kind {
            let literal = match &object.pinets_node().kind {
                ExprKind::Number { value, .. } => Some((Value::Num(*value), Ty::Float)),
                ExprKind::Bool(b) => Some((Value::Bool(*b), Ty::Bool)),
                _ => None,
            };
            if let Some((value, ty)) = literal {
                let Some(k) = literal_offset(index, 5000) else {
                    return Err(unsupported("a computed history offset on a literal", a.pos));
                };
                let ty = match &object.pinets_node().kind {
                    ExprKind::Number { raw, .. } if !raw.contains(['.', 'e', 'E']) => Ty::Int,
                    _ => ty,
                };
                return Ok((self.ta_record(Expr::Const(value), k, full), ty));
            }
        }
        // A computed history offset inside the value: the transformer's
        // treatment of names there is not modelled.
        let mut computed = false;
        crate::walk::expression(a, &mut |x| {
            if let ExprKind::Index { index, .. } = &x.kind {
                if literal_offset(index, 10000).is_none() {
                    computed = true;
                }
            }
        });
        if computed {
            return Err(unsupported(
                "a computed history offset in a ta argument",
                a.pos,
            ));
        }
        let start = self.prelude.len();
        let (value, ty) = self.param_expr(a, cx)?;
        if matches!(value, Expr::Block(_) | Expr::Tuple(_)) {
            return Err(unsupported("this ta argument", a.pos));
        }
        // An argument calling a user function keeps its place before a
        // later argument's hoisted calls (§4 T90).
        let value = if !cx.lazy
            && !matches!(value, Expr::Const(_) | Expr::Temp(_))
            && self.calls_user_function(a)
        {
            Expr::Temp(self.temp(value, node_id(a)))
        } else {
            value
        };
        let _ = start;
        // A constant whose history nobody reads needs no record.
        if !full {
            if let Expr::Const(v) = &value {
                return Ok((
                    TaArg {
                        source: TaSource::Value(Box::new(Expr::Const(v.clone()))),
                        offset: 0.0,
                        dynamic: None,
                    },
                    ty,
                ));
            }
        }
        Ok((self.ta_record(value, 0.0, full), ty))
    }

    /// A `$.params` record of a value, viewed `k` back.
    fn ta_record(&mut self, value: Expr, k: f64, full: bool) -> TaArg {
        let slot = self.new_slot(format!("p{}", self.slots.len()), SlotKind::Record);
        self.need_history(slot, if full { FULL_HISTORY } else { k as u32 });
        TaArg {
            source: TaSource::Record {
                slot,
                value: Box::new(value),
            },
            offset: k,
            dynamic: None,
        }
    }
}
