// SPDX-License-Identifier: AGPL-3.0-only

//! Calls of `request.security()` and `request.security_lower_tf()` (M3,
//! `pine-rs/DESIGN-M3.md` §M1.1).
//!
//! The generated JavaScript hoists the call with its arguments ahead of the
//! statement that holds it, in a function, a block, an IIFE or a lazy
//! operand too, never lazily:
//!
//! ```text
//! const p1 = request.param(sym, undefined, 'p1');
//! const p2 = request.param(tf, undefined, 'p2');
//! const p3 = $.stockRequestEvaluation('p3', false)            // the operand
//!   ? request.param(<expr>, undefined, 'p3') : [NaN, 'p3'];
//! const temp_1 = await request.security(p1, p2, p3);
//! ```
//!
//! and guards the statements hoisted out of the operand by the same
//! condition. Here the operand is one [`Step::Operand`]: `slices.rs` takes
//! it out of the chart's program and cuts the script at it.
//!
//! The value is a number, a bool, a text, a colour, an object or a collection,
//! or a tuple of them; of `request.security_lower_tf()` an array of the values
//! within the bar, for a tuple one a slot. A bool or a text of
//! `request.security()` that is na becomes `false` or `""`, where the type
//! checker knows the type (`_stockRequestMerge`, §M1.9): `bool(temp_1)`,
//! `math.__requestString(temp_1)`, `math.__requestTuple(temp_1, "01")`.

use std::fmt::Write as _;
use std::rc::Rc;

use pine_std::{Elem, Ty};
use pine_syntax::ast::{self, BinaryOp, ExprKind, UnaryOp};
use pine_vm::ir::{
    DataKind, Expr, Held, Intrabars, Operand, Plan, PriceColumn, RequestOption, RequestSite, Step,
};
use pine_vm::{BarState, BuiltinSeries, Value};

use crate::lower::{
    callee_name, literal_offset, unsupported, ArgParam, Cx, Lowered, Lowering, PRICE_SERIES,
};
use crate::order::node_id;
use crate::CompileError;

/// Which of the two requests of prices.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Security,
    Intrabars,
}

impl Kind {
    pub(crate) fn of(name: &str) -> Option<Kind> {
        match name {
            "request.security" => Some(Kind::Security),
            "request.security_lower_tf" => Some(Kind::Intrabars),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Kind::Security => "request.security",
            Kind::Intrabars => "request.security_lower_tf",
        }
    }

    /// The parameters in their order (`SECURITY_SIGNATURES`).
    fn parameters(self) -> &'static [&'static str] {
        match self {
            Kind::Security => &[
                "symbol",
                "timeframe",
                "expression",
                "gaps",
                "lookahead",
                "ignore_invalid_symbol",
                "currency",
                "calc_bars_count",
            ],
            Kind::Intrabars => &[
                "symbol",
                "timeframe",
                "expression",
                "ignore_invalid_symbol",
                "currency",
                "ignore_invalid_timeframe",
                "calc_bars_count",
            ],
        }
    }
}

/// The arguments of a call by parameter.
struct Bound<'a> {
    kind: Kind,
    args: Vec<Option<&'a ast::Arg>>,
}

impl<'a> Bound<'a> {
    fn get(&self, name: &str) -> Option<&'a ast::Arg> {
        let at = self.kind.parameters().iter().position(|p| *p == name)?;
        self.args[at]
    }
}

/// The lowered operand: its steps, its value, the types of its slots, and
/// whether it is a tuple.
struct Lifted {
    steps: Vec<Step>,
    value: Expr,
    types: Vec<Ty>,
    tuple: bool,
}

/// A request already made in the block, for the same one written again
/// (`inspectSecurityCalls`, §M1.7): the temporary of its value, or for
/// `request.security_lower_tf()`, which makes new arrays, the call.
#[derive(Clone)]
pub(crate) struct Made {
    value: Expr,
    types: Vec<Ty>,
    tuple: bool,
}

/// The `ta.*` whose value two equal calls share (`scalarTA`; `change`, `mom`
/// and `roc` have their source frame as a last argument, and none).
const SCALAR_TA: &[&str] = &[
    "alma",
    "atr",
    "cmo",
    "correlation",
    "dev",
    "ema",
    "highest",
    "highestbars",
    "hma",
    "linreg",
    "lowest",
    "lowestbars",
    "median",
    "rma",
    "rsi",
    "sma",
    "stdev",
    "swma",
    "tr",
    "variance",
    "vwma",
    "wma",
];

/// The candles of `$.data`.
const CANDLES: &[&str] = &[
    "open", "high", "low", "close", "volume", "hl2", "hlc3", "ohlc4", "hlcc4",
];

impl Lowering {
    /// Which built-in request of prices a call is.
    fn request_kind(&self, callee: &ast::Expr) -> Option<Kind> {
        let name = callee_name(callee)?;
        Kind::of(&name).filter(|_| !self.funcs.declared(&name) && !self.hides("request"))
    }

    pub(crate) fn is_request(&self, callee: &ast::Expr) -> bool {
        self.request_kind(callee).is_some()
    }

    /// Which request of data a call is.
    pub(crate) fn data_kind(&self, callee: &ast::Expr) -> Option<DataKind> {
        let name = callee_name(callee)?;
        data_kind(&name).filter(|_| !self.funcs.declared(&name) && !self.hides("request"))
    }

    /// A member of `request` that is called: hoisted ahead of its statement
    /// wherever it stands, but for the condition of a `while`.
    pub(crate) fn is_hoisted_request(&self, callee: &ast::Expr) -> bool {
        self.is_request(callee) || self.data_kind(callee).is_some()
    }

    /// `const temp_1 = request.financial(p1, p2, …)`: the arguments in the order
    /// of the parameters, `undefined` for those left out.
    pub(crate) fn data_call(
        &mut self,
        e: &ast::Expr,
        kind: DataKind,
        args: &[ast::Arg],
    ) -> Result<Lowered, CompileError> {
        let name = format!("request.{}", kind.name());
        let bound = bind_to(kind.parameters(), &name, args, e.pos)?;
        // `while n < request.financial(…)`: made anew at every test, where it
        // stands.
        let in_place = self.loop_test;
        let cx = Cx {
            lazy: in_place,
            ..Cx::STATEMENT
        };
        if self.loose && !in_place {
            return Err(unsupported(
                format!("{name}() after an argument that may fail"),
                e.pos,
            ));
        }
        let (loose, start) = (self.loose, self.origins.len());
        let outside = (!in_place).then(|| self.outside_request());
        let values: Result<Vec<Expr>, CompileError> = kind
            .parameters()
            .iter()
            .zip(&bound)
            .map(|(parameter, arg)| {
                let Some(arg) = arg else {
                    return Ok(Expr::Const(Value::Undef));
                };
                let (value, ty) = self.ordered_argument(&arg.value, cx, ArgParam::Request)?;
                let fits = match *parameter {
                    "index" | "ticks_per_row" | "va_percent" | "imbalance_percent" => {
                        ty.is_numeric()
                    }
                    p if p.starts_with("ignore_") => ty == Ty::Bool,
                    _ => ty == Ty::Str,
                };
                if !fits && ty != Ty::Na {
                    return Err(unsupported(
                        format!("{name}() with a {} {parameter}", ty.name()),
                        arg.start,
                    ));
                }
                // An account's currency written there is the declared one
                // (DESIGN.md §4 T218); so is a JavaScript variable that has it.
                if kind == DataKind::CurrencyRate && ty == Ty::Str {
                    if let Some(read) = self.declared_currency(&arg.value) {
                        return Ok(match in_place {
                            true => read,
                            false => Expr::Temp(self.temp(read, node_id(&arg.value))),
                        });
                    }
                    if matches!(value, Expr::Local(_)) && self.account_currency_read {
                        return Err(unsupported(
                            format!(
                                "{name}() of a block's variable next to strategy.account_currency"
                            ),
                            arg.start,
                        ));
                    }
                }
                Ok(match value {
                    Expr::Const(_) | Expr::Temp(_) | Expr::Env(_) => value,
                    value if in_place => value,
                    value => Expr::Temp(self.temp(value, node_id(&arg.value))),
                })
            })
            .collect();
        if let Some(outside) = outside {
            self.back_outside(outside);
        }
        self.loose = loose;
        let values = values?;
        let site = self.site(&name, String::new(), Vec::new(), e.pos.line);
        let ty = match kind {
            DataKind::Footprint => Ty::Udt(pine_vm::object::FOOTPRINT),
            _ => Ty::Float,
        };
        let call = Expr::Data {
            kind,
            site,
            args: values,
        };
        if in_place {
            return Ok((call, ty));
        }
        let temp = self.temp(call, node_id(e));
        self.order_of_parameters(start, kind.parameters(), args);
        Ok((Expr::Temp(temp), ty))
    }

    /// The generator has put named arguments in the places of the parameters:
    /// where they are written in another order, the steps from `start` on keep
    /// the one they were lowered in.
    fn order_of_parameters(&mut self, start: usize, parameters: &[&str], args: &[ast::Arg]) {
        let place = |(i, a): (usize, &ast::Arg)| match &a.name {
            Some(n) => parameters.iter().position(|p| *p == n.text),
            None => Some(i),
        };
        let places: Vec<Option<usize>> = args.iter().enumerate().map(place).collect();
        if !places.is_sorted() {
            self.origins[start..].fill(0);
        }
    }

    /// A request as a value.
    pub(crate) fn security_value(
        &mut self,
        e: &ast::Expr,
        args: &[ast::Arg],
    ) -> Result<Lowered, CompileError> {
        let (value, types, tuple) = self.security_call(e, args, false)?;
        match types[..] {
            [ty] if !tuple => Ok((value, ty)),
            _ => Err(unsupported(
                "the tuple of a request outside a tuple declaration",
                e.pos,
            )),
        }
    }

    /// `[a, b] = request.security(...)`: the call and the types of its slots.
    /// `declared`: in a tuple declaration, a JavaScript block of its own.
    pub(crate) fn security_tuple(
        &mut self,
        e: &ast::Expr,
        args: &[ast::Arg],
        declared: bool,
    ) -> Result<(Expr, Vec<Ty>), CompileError> {
        let (value, types, tuple) = self.security_call(e, args, declared)?;
        if !tuple {
            return Err(unsupported("a tuple from one requested value", e.pos));
        }
        Ok((value, types))
    }

    /// `declared`: in a tuple declaration, a JavaScript block of its own.
    fn security_call(
        &mut self,
        e: &ast::Expr,
        args: &[ast::Arg],
        declared: bool,
    ) -> Result<(Expr, Vec<Ty>, bool), CompileError> {
        let pos = e.pos;
        let ExprKind::Call { callee, .. } = &e.pinets_node().kind else {
            unreachable!("a call")
        };
        let kind = self.request_kind(callee).expect("a request");
        let name = kind.name();
        let refused = |what: &str| Err(unsupported(format!("{name}() {what}"), pos));
        // Made anew at every test, where it stands (`while n < request…`).
        let in_place = std::mem::replace(&mut self.loop_test, false);
        if in_place {
            self.loop_test = true;
            if declared || self.in_operands > 0 || self.changing(args) {
                return refused("in the condition of a loop that changes it");
            }
            self.loop_test = false;
            let made = self.security_parts(e, kind, args, declared, true);
            self.loop_test = true;
            return made;
        }
        self.security_parts(e, kind, args, declared, false)
    }

    /// Whether the arguments of a request in the condition of a `while` may
    /// change from test to test: they call the script's functions, read an
    /// object, or a variable that the loop writes.
    fn changing(&self, args: &[ast::Arg]) -> bool {
        let mut changes = false;
        for a in args {
            crate::walk::expression(&a.value, &mut |e| {
                changes |= match &e.kind {
                    ExprKind::Ident { name, .. } => {
                        self.loop_writes.contains(name)
                            || self.funcs.declared(name)
                            || matches!(self.lookup(name), Some(b) if is_object(&b.ty()))
                    }
                    ExprKind::Call { callee, .. } => match callee_name(callee) {
                        Some(name) => {
                            self.funcs.declared(&name)
                                || self.is_request(callee)
                                || self.data_kind(callee).is_some()
                                || !(name.starts_with("ta.")
                                    || name.starts_with("math.")
                                    || matches!(
                                        name.as_str(),
                                        "nz" | "na" | "int" | "float" | "str.tostring"
                                    ))
                        }
                        None => true,
                    },
                    ExprKind::Index { .. } => false,
                    ExprKind::If(_)
                    | ExprKind::Switch(_)
                    | ExprKind::ForRange(_)
                    | ExprKind::ForIn(_)
                    | ExprKind::While(_) => true,
                    _ => false,
                };
            });
        }
        changes
    }

    /// `in_place`: in the condition of a `while`, the arguments evaluated where
    /// they stand. The operand goes ahead of the loop: a slice makes the call
    /// there, once, without the loop (`cut.rs`).
    fn security_parts(
        &mut self,
        e: &ast::Expr,
        kind: Kind,
        args: &[ast::Arg],
        declared: bool,
        in_place: bool,
    ) -> Result<(Expr, Vec<Ty>, bool), CompileError> {
        let pos = e.pos;
        let name = kind.name();
        let refused = |what: &str| Err(unsupported(format!("{name}() {what}"), pos));
        if self.loose {
            return refused("after an argument that may fail");
        }
        let bound = bind(kind, args, pos)?;
        let (Some(symbol), Some(timeframe), Some(expression)) = (
            bound.get("symbol"),
            bound.get("timeframe"),
            bound.get("expression"),
        ) else {
            return refused("without its symbol, timeframe or expression");
        };
        // What is written out is the site's, anything else the call's.
        let on = |what: &str| {
            let value = bound.get(what).map(|a| a.value.pinets_node());
            match value.map(|v| &v.kind) {
                Some(ExprKind::Bool(b)) => Some(*b),
                Some(_) => merge_flag(value.expect("a value"), what),
                None => Some(false),
            }
        };
        let written = |what: &str| on(what).unwrap_or(false);
        // A tuple declaration is a block of its own: a value of
        // `request.security()` made in one is no later call's.
        let same = match declared && kind == Kind::Security || in_place {
            true => None,
            false => self.fingerprint(kind, args, pos),
        };
        let known = same
            .as_ref()
            .and_then(|f| self.made.last().and_then(|m| m.get(f)).cloned());
        if let Some(made) = known {
            let value = match made.value {
                Expr::Temp(_) => made.value,
                call => Expr::Temp(self.temp(call, node_id(e))),
            };
            return Ok(self.merged(pos, value, made.types, made.tuple));
        }
        let outside = self.outside_request();
        let start = self.origins.len();
        let alone = self.prelude.len();
        let parts = (|| {
            let symbol = self.request_text(symbol, "symbol", in_place)?;
            let timeframe = self.request_text(timeframe, "timeframe", in_place)?;
            self.in_operands += 1;
            // `>` and its like are JavaScript's own in the condition of a loop.
            let cx = Cx {
                native: in_place,
                ..Cx::STATEMENT
            };
            let lifted = self.operand(&expression.value, cx);
            self.in_operands -= 1;
            // What stood in the operand went with it.
            self.loose = false;
            // The arguments behind it run behind it, there too.
            let place = self.prelude.len();
            let mut options = Vec::new();
            for name in &kind.parameters()[3..] {
                let Some(arg) = bound.get(name) else { continue };
                let (option, ty) = match *name {
                    "calc_bars_count" => (RequestOption::Count, Ty::Int),
                    "currency" => (RequestOption::Currency, Ty::Str),
                    name if on(name).is_some() => continue,
                    "gaps" => (RequestOption::Gaps, Ty::Str),
                    "lookahead" => (RequestOption::Lookahead, Ty::Str),
                    "ignore_invalid_symbol" => (RequestOption::IgnoreSymbol, Ty::Bool),
                    _ => (RequestOption::IgnoreTimeframe, Ty::Bool),
                };
                options.push((option, self.request_option(arg, name, ty, in_place)?));
            }
            Ok((symbol, timeframe, lifted?, place, options))
        })();
        self.back_outside(outside);
        self.loose = false;
        let (symbol, timeframe, lifted, place, options) = parts?;
        let held = self.held(&lifted.types);
        if let Some(h) = &held {
            if h.types.iter().any(|t| crate::udt::is_footprint(*t)) {
                return refused("of a footprint");
            }
        }
        let mut object = match lifted.types[..] {
            [ty] if !lifted.tuple => self.object_operand(ty, expression),
            _ => None,
        };
        let named_field = match lifted.types[..] {
            [Ty::Udt(id)] if !lifted.tuple => {
                let names = &self.udts.infos[id as usize].names;
                names.iter().any(|n| kind.parameters().contains(&&**n))
            }
            _ => false,
        };
        let intrabars = (kind == Kind::Intrabars).then(|| Intrabars {
            ints: self.int_slots(pos, expression, lifted.types.len()),
            ignore_timeframe: written("ignore_invalid_timeframe"),
            hinted: !lifted.tuple || self.knows_width(&expression.value),
        });
        if let Some(i) = &intrabars {
            let letters: String = i.ints.iter().map(|i| if *i { '1' } else { '0' }).collect();
            let id = match (lifted.tuple, i.hinted) {
                (false, _) => letters,
                (true, true) => format!("({letters}"),
                (true, false) => format!("?{letters}"),
            };
            object = Some(self.site(pine_std::core::INTRABAR, id, vec!["value"], pos.line));
        }
        let site = self.requests.len() as u32;
        let shape = self.shape(&expression.value, in_place);
        // The intrabars of a field of the symbol take the script.
        let candles = |c: &PriceColumn| matches!(c, PriceColumn::Price(..));
        let imported = self.in_library();
        let plan = match self.columns(&expression.value) {
            Some(columns) if kind == Kind::Security || columns.iter().all(candles) => {
                Plan::Columns(columns)
            }
            _ => Plan::Pending,
        };
        self.requests.push(RequestSite {
            gaps: written("gaps"),
            lookahead: written("lookahead"),
            ignore_invalid: written("ignore_invalid_symbol"),
            intrabars,
            width: lifted.tuple.then_some(lifted.types.len()),
            // In a function of a library a call counts by where it stands.
            quota: shape.as_deref().filter(|_| !imported).map(Rc::from),
            imported,
            everywhere: false,
            tested: in_place,
            object,
            objects: held,
            named_field,
            id: site,
            file: pos.file,
            line: pos.line,
            column: pos.column,
            instance: self.funcs.instance,
            plan,
            slices: Vec::new(),
            place: Default::default(),
            unread: false,
            direct: None,
            limited: None,
        });
        let temp = self.new_temp();
        let origin = node_id(e);
        let operand = Step::Operand(Box::new(Operand {
            site,
            temp,
            steps: lifted.steps,
            value: lifted.value,
            stateless: shape.is_some(),
            closed: match &expression.value.pinets_node().kind {
                // The offset's check is hoisted (R38).
                ExprKind::Index { index, .. } if literal_offset(index, 5000).is_none() => {
                    Some(false)
                }
                _ => self.closed(&expression.value, false),
            },
        }));
        self.prelude.insert(place, operand);
        self.origins.insert(place, node_id(&expression.value));
        let call = Expr::Request {
            site,
            symbol: Box::new(symbol),
            timeframe: Box::new(timeframe),
            options,
            operand: temp,
        };
        if in_place {
            let types = lifted.types;
            if kind != Kind::Security || lifted.tuple || self.prelude.len() != alone + 1 {
                return refused("of these arguments in the condition of a loop");
            }
            return Ok((call, types, false));
        }
        let again = (kind == Kind::Intrabars).then(|| call.clone());
        let temp = self.temp(call, origin);
        self.order_of_parameters(start, kind.parameters(), args);
        let types: Vec<Ty> = match kind {
            Kind::Security => lifted.types,
            Kind::Intrabars => {
                let array = |t: &Ty| Ty::Array(Elem::of(*t));
                lifted.types.iter().map(array).collect()
            }
        };
        // One in the operand of another has no value on the chart that a later
        // one like it could take.
        let same = same.filter(|_| self.in_operands == 0);
        if let (Some(f), Some(made)) = (same, self.made.last_mut()) {
            let entry = Made {
                value: again.unwrap_or(Expr::Temp(temp)),
                types: types.clone(),
                tuple: lifted.tuple,
            };
            made.insert(f, entry);
        }
        Ok(self.merged(pos, Expr::Temp(temp), types, lifted.tuple))
    }

    /// The objects a value of these types may hold.
    fn held(&self, types: &[Ty]) -> Option<Held> {
        if !types.iter().any(is_object) {
            return None;
        }
        let mut held = Held::default();
        let mut work = types.to_vec();
        while let Some(ty) = work.pop() {
            let element = |e: Elem| match e {
                Elem::Udt(id) => vec![Ty::Udt(id)],
                _ => Vec::new(),
            };
            let inner = match ty {
                Ty::Udt(id) if !held.types.contains(&id) => {
                    held.types.push(id);
                    let fields = self.udts.fields.get(id as usize);
                    fields.map_or(Vec::new(), |f| f.iter().map(|(_, ty)| *ty).collect())
                }
                Ty::Array(e) | Ty::Matrix(e) => {
                    held.collections = true;
                    element(e)
                }
                Ty::Map(_, value) => {
                    held.collections = true;
                    element(value)
                }
                _ => Vec::new(),
            };
            work.extend(inner);
        }
        Some(held)
    }

    /// `intColumns`: the slots known to be ints, or if none is, the candles'
    /// times.
    fn int_slots(&self, pos: ast::Pos, operand: &ast::Arg, count: usize) -> Rc<[bool]> {
        if let Some(ints) = self.int_intrabars.get(&pos) {
            return (0..count)
                .map(|i| ints.get(i).copied().unwrap_or(false))
                .collect();
        }
        let time = |c: &PriceColumn| match c {
            PriceColumn::Price(series, _) => Some(series.is_helper()),
            PriceColumn::Symbol(_) => None,
        };
        let candles = self
            .columns(&operand.value)
            .and_then(|columns| columns.iter().map(time).collect::<Option<Vec<_>>>());
        match candles {
            Some(ints) => Rc::from(ints),
            None => vec![false; count].into(),
        }
    }

    /// `operand.width`: a tuple written out, or a function's that ends with one.
    fn knows_width(&self, e: &ast::Expr) -> bool {
        match &e.pinets_node().kind {
            ExprKind::Tuple(_) => true,
            ExprKind::Call { callee, .. } => match &callee.pinets_node().kind {
                ExprKind::Ident { name, .. } => self.funcs.ends_with_tuple(name),
                _ => false,
            },
            _ => false,
        }
    }

    /// [`RequestSite::object`] of an operand of this type.
    fn object_operand(&mut self, ty: Ty, arg: &ast::Arg) -> Option<u32> {
        if !is_object(&ty) {
            return None;
        }
        let name = pine_std::core::UNMADE;
        Some(self.site(name, String::new(), vec!["value"], arg.start.line))
    }

    /// `_stockRequestMerge`: the na of a bool is `false`, of a text `""`,
    /// where the type checker knows the type.
    fn merged(
        &mut self,
        pos: ast::Pos,
        value: Expr,
        mut types: Vec<Ty>,
        tuple: bool,
    ) -> (Expr, Vec<Ty>, bool) {
        let Some(mask) = self.front.merges.get(&pos).cloned() else {
            return (value, types, tuple);
        };
        let kinds: Vec<char> = match mask.as_str() {
            "bool" => vec!['1'],
            "string" => vec!['s'],
            slots => slots.chars().collect(),
        };
        for (ty, kind) in types.iter_mut().zip(&kinds) {
            match kind {
                '1' => *ty = Ty::Bool,
                's' => *ty = Ty::Str,
                _ => {}
            }
        }
        let site = self.site(pine_std::core::MERGE, mask, vec!["value"], pos.line);
        let value = Expr::Call {
            f: pine_std::core::merge_request,
            site,
            args: vec![value],
        };
        (value, types, tuple)
    }

    /// The symbol or the timeframe: `const pN = request.param(value)`. One
    /// that cannot fail stays in the call.
    fn request_text(
        &mut self,
        arg: &ast::Arg,
        name: &str,
        in_place: bool,
    ) -> Result<Expr, CompileError> {
        let (value, ty) = self.ordered_argument(&arg.value, Cx::STATEMENT, ArgParam::Plain)?;
        if ty != Ty::Str {
            return Err(unsupported(
                format!("request.security() with a {} {name}", ty.name()),
                arg.start,
            ));
        }
        self.loose = false;
        Ok(match value {
            Expr::Const(_) | Expr::Temp(_) | Expr::Env(_) => value,
            value if in_place => value,
            value => Expr::Temp(self.temp(value, node_id(&arg.value))),
        })
    }

    /// Another argument: `const pN = request.param(value)`, behind the operand.
    fn request_option(
        &mut self,
        arg: &ast::Arg,
        name: &str,
        expected: Ty,
        in_place: bool,
    ) -> Result<Expr, CompileError> {
        let (value, ty) = self.ordered_argument(&arg.value, Cx::STATEMENT, ArgParam::Plain)?;
        if ty != expected && !(ty == Ty::Na && matches!(expected, Ty::Int | Ty::Str)) {
            return Err(unsupported(
                format!("a request with a {} {name}", ty.name()),
                arg.start,
            ));
        }
        self.loose = false;
        Ok(match value {
            Expr::Const(_) | Expr::Temp(_) => value,
            value if in_place => value,
            value => Expr::Temp(self.temp(value, node_id(&arg.value))),
        })
    }

    /// The operand, taken out of the statement with what it hoisted.
    fn operand(&mut self, e: &ast::Expr, cx: Cx) -> Result<Lifted, CompileError> {
        let param = ArgParam::Request;
        let start = self.prelude.len();
        let ahead = self.redirected_records.as_ref().map_or(0, Vec::len);
        let node = e.pinets_node();
        // A constant or a built-in variable written as the operand itself is
        // hoisted without `request.param`: the call does not find its
        // operand and the script stops (R28).
        if let ExprKind::Member { .. } = &node.kind {
            let name = callee_name(node).unwrap_or_default();
            if crate::slices::is_getter(&name) {
                return Err(unsupported(
                    format!("request.security() of {name} itself"),
                    node.pos,
                ));
            }
        }
        let (value, types, tuple) = match &node.kind {
            ExprKind::Tuple(items) => {
                let mut values = Vec::with_capacity(items.len());
                let mut types = Vec::with_capacity(items.len());
                for item in items {
                    // `[make(src).v, close]`: a field of a call stays as it is
                    // written there, and with it the script's variables.
                    if let ExprKind::Member { object, .. } = &item.pinets_node().kind {
                        let root = crate::udt::chain_root(object).map(|r| &r.kind);
                        if matches!(root, Some(ExprKind::Call { .. })) {
                            if let Some(message) = self.bare_error(object)? {
                                self.sandbox_error(message);
                                return Err(unsupported("a bare object", item.pos));
                            }
                        }
                    }
                    let (v, ty) = self.expr(item, cx)?;
                    values.push(v);
                    types.push(ty);
                }
                (Expr::Tuple(values), types, true)
            }
            ExprKind::Call { callee, args, .. } if self.is_request(callee) => {
                self.security_call(node, args, false)?
            }
            ExprKind::Call { callee, args, .. } => {
                let user = self.tuple_call(node)?;
                let ta = callee_name(callee)
                    .filter(|n| !self.funcs.declared(n))
                    .and_then(|n| pine_std::ta::function(&n))
                    .filter(|d| {
                        matches!(d.returns, pine_std::ta::Returns::Tuple(_))
                            || d.name == "ta.vwap" && args.len() == 3
                    });
                match (user, ta) {
                    (Some(call), _) => match call.tuple {
                        Some(types) => (call.expr, types, true),
                        None => (call.expr, vec![call.ty], false),
                    },
                    (None, Some(def)) => {
                        let (expr, n) = self.ta_tuple_call(node, def, args, cx)?;
                        (expr, vec![Ty::Float; n], true)
                    }
                    (None, None) => {
                        let (v, ty) = self.ordered_argument(e, cx, param)?;
                        (v, vec![ty], false)
                    }
                }
            }
            _ => {
                let (v, ty) = self.ordered_argument(e, cx, param)?;
                (v, vec![ty], false)
            }
        };
        let captured = |t: &&Ty| {
            t.is_numeric()
                || matches!(
                    t,
                    Ty::Bool
                        | Ty::Str
                        | Ty::Color
                        | Ty::Enum(_)
                        | Ty::Udt(_)
                        | Ty::Array(_)
                        | Ty::Map(..)
                        | Ty::Matrix(_)
                )
        };
        if let Some(ty) = types.iter().find(|t| !captured(t)) {
            return Err(unsupported(
                format!("request.security() of a {} value", ty.name()),
                e.pos,
            ));
        }
        // `else if request.security(…, (x + 1)[1]) > 0`: the record is taken
        // ahead of the whole chain, behind the operand's guard.
        if self.redirected_records.as_ref().map_or(0, Vec::len) != ahead {
            return Err(unsupported(
                "request.security() of a history record in an else if's condition",
                e.pos,
            ));
        }
        self.origins.truncate(start);
        Ok(Lifted {
            steps: self.prelude.split_off(start),
            value,
            types,
            tuple,
        })
    }

    /// `price` and `security` of `requestExpressionPlans`
    /// (`web/src/pine-unused.ts`): a candle column, each a literal number of
    /// bars back, a field of the symbol, or a tuple of them.
    fn columns(&self, e: &ast::Expr) -> Option<Vec<PriceColumn>> {
        let field = |e: &ast::Expr| {
            let name = callee_name(e.pinets_node())?;
            let field = name.strip_prefix("syminfo.")?;
            (matches!(field, "tickerid" | "expiration_date" | "current_contract")
                && !self.hides("syminfo"))
            .then(|| PriceColumn::Symbol(Rc::from(field)))
        };
        let column = |e: &ast::Expr| {
            let price = |(series, back)| PriceColumn::Price(series, back);
            self.column(e).map(price).or_else(|| field(e))
        };
        match &e.pinets_node().kind {
            ExprKind::Tuple(items) if !items.is_empty() => items.iter().map(column).collect(),
            _ => column(e).map(|c| vec![c]),
        }
    }

    fn column(&self, e: &ast::Expr) -> Option<(BuiltinSeries, u32)> {
        let node = e.pinets_node();
        let (name, offset) = match &node.kind {
            ExprKind::Ident { name, .. } => (name, 0),
            ExprKind::Index { object, index } => {
                match (&object.pinets_node().kind, &index.pinets_node().kind) {
                    (ExprKind::Ident { name, .. }, ExprKind::Number { value, .. })
                        if value.fract() == 0.0 && (0.0..=10000.0).contains(value) =>
                    {
                        (name, *value as u32)
                    }
                    _ => return None,
                }
            }
            _ => return None,
        };
        if !PRICE_SERIES.contains(&name.as_str()) || self.lookup(name).is_some() {
            return None;
        }
        Some((BuiltinSeries::from_name(name)?, offset))
    }

    /// Whether this is in a function of a library, but for a method, by the
    /// name the generated JavaScript has for it (`user$Library$3$f`).
    fn in_library(&self) -> bool {
        let Some(name) = self.funcs.active.last() else {
            return false;
        };
        !self.funcs.is_method(name)
            && name.match_indices('$').any(|(i, _)| {
                let rest = &name[i + 1..];
                let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
                digits > 0 && rest[digits..].starts_with('$')
            })
    }

    /// The shape of a stateless operand (`stableExpression`): candles,
    /// literals and the operators the generator writes as such. Equal
    /// shapes are one request for the limit.
    fn shape(&self, e: &ast::Expr, native: bool) -> Option<String> {
        if let Some(columns) = self.columns(e) {
            if columns.iter().all(|c| matches!(c, PriceColumn::Price(..))) {
                let tuple = matches!(e.pinets_node().kind, ExprKind::Tuple(_));
                return Some(format!("prices {tuple} {columns:?}"));
            }
        }
        let mut out = String::new();
        self.write_shape(e, native, &mut out).then_some(out)
    }

    fn write_shape(&self, e: &ast::Expr, native: bool, out: &mut String) -> bool {
        let node = e.pinets_node();
        if let Some((series, offset)) = self.column(node) {
            let _ = write!(out, "{}[{offset}]", series.name());
            return true;
        }
        match &node.kind {
            ExprKind::Number { value, .. } => {
                let _ = write!(out, "{}", Value::Num(*value));
                true
            }
            ExprKind::Bool(b) => {
                let _ = write!(out, "{b}");
                true
            }
            ExprKind::String { value, .. } | ExprKind::Color { value, .. } => {
                let _ = write!(out, "{value:?}");
                true
            }
            ExprKind::Unary { op, operand } => {
                out.push_str(match op {
                    UnaryOp::Neg => "(neg ",
                    UnaryOp::Plus => "(plus ",
                    UnaryOp::Not | UnaryOp::Bang => "(not ",
                });
                let ok = self.write_shape(operand, native, out);
                out.push(')');
                ok
            }
            ExprKind::Binary { op, left, right } => {
                // A comparison is a call (`math.__gt`), but for these in the
                // condition of a loop.
                let compared = matches!(
                    op,
                    BinaryOp::Lt | BinaryOp::Le | BinaryOp::Gt | BinaryOp::Ge
                );
                if !(native && compared
                    || matches!(
                        op,
                        BinaryOp::Add
                            | BinaryOp::Sub
                            | BinaryOp::Mul
                            | BinaryOp::Div
                            | BinaryOp::Mod
                            | BinaryOp::And
                            | BinaryOp::Or
                    ))
                {
                    return false;
                }
                let _ = write!(out, "({} ", op.pinets_operator());
                let ok = self.write_shape(left, native, out) && {
                    out.push(' ');
                    self.write_shape(right, native, out)
                };
                out.push(')');
                ok
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                out.push_str("(? ");
                let ok = [test, then, otherwise].iter().all(|x| {
                    let ok = self.write_shape(x, native, out);
                    out.push(' ');
                    ok
                });
                out.push(')');
                ok
            }
            ExprKind::Tuple(items) => {
                out.push('[');
                let ok = items.iter().all(|x| {
                    let ok = self.write_shape(x, native, out);
                    out.push(' ');
                    ok
                });
                out.push(']');
                ok
            }
            _ => false,
        }
    }

    // -----------------------------------------------------------------
    // What the JavaScript engine sees in the text of the arguments.

    /// `fingerprint` of `inspectSecurityCalls`: equal texts are one request
    /// in a block, when they name only candles, literals, constants and the
    /// `ta.*` that give one number. `None`: never the same. The code generator
    /// has put named arguments in their places by then, `undefined` for those
    /// left out before the last.
    fn fingerprint(&self, kind: Kind, args: &[ast::Arg], pos: ast::Pos) -> Option<String> {
        let bound = bind(kind, args, pos).ok()?.args;
        let last = bound.iter().rposition(Option::is_some)?;
        let mut out = format!("{}\u{1}", kind.name());
        for a in &bound[..=last] {
            match a {
                Some(a) => self.write_fingerprint(&crate::reassociate(&a.value), &mut out)?,
                None => out.push_str("undefined"),
            }
            out.push('\u{1}');
        }
        Some(out)
    }

    fn write_fingerprint(&self, e: &ast::Expr, out: &mut String) -> Option<()> {
        let node = e.pinets_node();
        let free = |name: &str| !self.hides(name);
        let candle = |e: &ast::Expr| match &e.pinets_node().kind {
            ExprKind::Ident { name, .. } if CANDLES.contains(&name.as_str()) && free(name) => {
                Some(name.clone())
            }
            _ => None,
        };
        if let Some(name) = candle(node) {
            let _ = write!(out, "{name} ");
            return Some(());
        }
        let all = |label: &str, parts: &[&ast::Expr], out: &mut String| {
            let _ = write!(out, "({label} ");
            for p in parts {
                self.write_fingerprint(p, out)?;
            }
            out.push(')');
            Some(())
        };
        match &node.kind {
            ExprKind::Number { value, .. } => write!(out, "{} ", Value::Num(*value)).ok(),
            ExprKind::Bool(b) => write!(out, "{b} ").ok(),
            ExprKind::String { value, .. } | ExprKind::Color { value, .. } => {
                write!(out, "{value:?} ").ok()
            }
            ExprKind::Index { object, index } => {
                let name = candle(object)?;
                let k = literal_offset(index, 10000)?;
                write!(out, "{name}[{k}] ").ok()
            }
            ExprKind::Member { .. } => {
                let name = callee_name(node)?;
                let space = name.split('.').next()?;
                let constant = matches!(space, "syminfo" | "timeframe" | "barmerge" | "currency");
                (constant && free(space))
                    .then(|| write!(out, "{name} "))?
                    .ok()
            }
            ExprKind::Unary { op, operand } => all(&format!("{op:?}"), &[operand], out),
            // `*` is a call (`$.stockPineMultiply`).
            ExprKind::Binary {
                op: BinaryOp::Mul, ..
            } => None,
            ExprKind::Binary { op, left, right } => all(op.pinets_operator(), &[left, right], out),
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => all("?", &[test, then, otherwise], out),
            ExprKind::Tuple(items) => all("[]", &items.iter().collect::<Vec<_>>(), out),
            ExprKind::Call { callee, args, .. } => {
                let name = callee_name(callee)?;
                let ta = name.strip_prefix("ta.").filter(|n| SCALAR_TA.contains(n))?;
                // In a function the state's id is made there, `$$.id + "_ta0"`.
                if self.funcs.current.is_some() || !free("ta") || self.funcs.declared(&name) {
                    return None;
                }
                let params = pine_std::ta::function(&name)?.params;
                let mut placed: Vec<Option<&ast::Expr>> = Vec::new();
                for (i, a) in args.iter().enumerate() {
                    let at = match &a.name {
                        Some(n) => params.iter().position(|p| *p == n.text)?,
                        None => i,
                    };
                    placed.resize(placed.len().max(at + 1), None);
                    placed[at] = Some(&a.value);
                }
                let _ = write!(out, "({ta} ");
                for p in placed {
                    match p {
                        Some(p) => self.write_fingerprint(p, out)?,
                        None => out.push_str("undefined "),
                    }
                }
                out.push(')');
                Some(())
            }
            _ => None,
        }
    }

    /// `independent` of `projectPineRequestCapture`, on the operand's own
    /// text: nothing of it is hoisted ahead, no variable, no built-in
    /// variable that is called (R42). What the functions it calls use is
    /// judged later. `None`: not worked out.
    fn closed(&self, e: &ast::Expr, lazy: bool) -> Option<bool> {
        let node = e.pinets_node();
        let both = |parts: &[(&ast::Expr, bool)]| {
            let mut out = Some(true);
            for (e, lazy) in parts {
                match self.closed(e, *lazy) {
                    Some(true) => {}
                    Some(false) => return Some(false),
                    None => out = None,
                }
            }
            out
        };
        match &node.kind {
            ExprKind::Number { .. }
            | ExprKind::Bool(_)
            | ExprKind::String { .. }
            | ExprKind::Color { .. } => Some(true),
            ExprKind::Ident { name, .. } => Some(self.lookup(name).is_none()),
            ExprKind::Member { object, .. } => {
                if self.udt_of(object).is_some() || self.enum_member(node).is_some() {
                    return Some(false);
                }
                let name = callee_name(node)?;
                let space = name.split('.').next().unwrap_or("");
                if self.hides(space) || crate::slices::is_getter(&name) {
                    return Some(false);
                }
                let mode = name.strip_prefix("runtime.calculation.mode");
                let known = mode.is_some_and(|m| matches!(m, "" | ".chart" | ".alert"))
                    || name
                        .strip_prefix("barstate.")
                        .is_some_and(|n| BarState::from_name(n).is_some())
                    || pine_std::environment::ty(&name).is_some()
                    || pine_std::environment::constant_value(&name).is_some();
                known.then_some(true)
            }
            ExprKind::Index { object, index } => {
                let ExprKind::Ident { name, .. } = &object.pinets_node().kind else {
                    // A record, hoisted.
                    return Some(false);
                };
                if self.lookup(name).is_some() || BuiltinSeries::from_name(name).is_none() {
                    return Some(false);
                }
                // `bar_index` is captured at a function's entry.
                if name == "bar_index"
                    && self.funcs.current.is_some()
                    && !crate::func::literal_zero(index)
                {
                    return Some(false);
                }
                if literal_offset(index, 5000).is_some() {
                    return Some(true);
                }
                self.closed(index, lazy)
            }
            ExprKind::Unary { operand, .. } => self.closed(operand, lazy),
            ExprKind::Binary { op, left, right } => {
                let rest = lazy || matches!(op, BinaryOp::And | BinaryOp::Or);
                both(&[(left, lazy), (right, rest)])
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => both(&[(test, lazy), (then, true), (otherwise, true)]),
            ExprKind::Tuple(items) => both(&items.iter().map(|i| (i, lazy)).collect::<Vec<_>>()),
            ExprKind::Call { callee, args, .. } => {
                let name = callee_name(callee);
                // Hoisted ahead of the operand's value.
                if self.is_hoisted_request(callee) {
                    return Some(false);
                }
                let user = name
                    .as_ref()
                    .is_some_and(|n| self.user_target(node, n).is_some());
                // The arguments of a call are hoisted, or named after the
                // frame of the function the request is in.
                if !(user && args.is_empty()) && (!lazy || self.funcs.current.is_some()) {
                    return Some(false);
                }
                let name = name?;
                if !user
                    && pine_std::function(&name).is_none()
                    && pine_std::ta::function(&name).is_none()
                {
                    // A method, or one of the drawing calls.
                    return match &callee.pinets_node().kind {
                        ExprKind::Member { object, .. } => match self.closed(object, lazy) {
                            Some(false) => Some(false),
                            _ => None,
                        },
                        _ => None,
                    };
                }
                both(&args.iter().map(|a| (&a.value, true)).collect::<Vec<_>>())
            }
            _ => None,
        }
    }

    /// The arguments of a request are lowered as if nothing were around
    /// them: they are hoisted ahead of the statement.
    fn outside_request(&mut self) -> Outside {
        Outside {
            return_expr: std::mem::replace(&mut self.funcs.return_expr, false),
            new_args_twice: std::mem::replace(&mut self.new_args_twice, false),
            in_receiver: std::mem::replace(&mut self.in_receiver, false),
            in_offset: std::mem::replace(&mut self.in_offset, false),
            no_records: std::mem::replace(&mut self.no_records, false),
            bare_records: std::mem::replace(&mut self.bare_records, false),
            tuple_types: self.tuple_types.take(),
        }
    }

    fn back_outside(&mut self, saved: Outside) {
        self.funcs.return_expr = saved.return_expr;
        self.new_args_twice = saved.new_args_twice;
        self.in_receiver = saved.in_receiver;
        self.in_offset = saved.in_offset;
        self.no_records = saved.no_records;
        self.bare_records = saved.bare_records;
        self.tuple_types = saved.tuple_types;
    }
}

fn is_object(ty: &Ty) -> bool {
    matches!(ty, Ty::Udt(_) | Ty::Array(_) | Ty::Map(..) | Ty::Matrix(_))
}

/// The lowering's state around a request.
struct Outside {
    return_expr: bool,
    new_args_twice: bool,
    in_receiver: bool,
    in_offset: bool,
    no_records: bool,
    bare_records: bool,
    tuple_types: Option<Vec<Vec<Ty>>>,
}

/// The arguments by parameter; named ones follow the positional ones.
fn bind(kind: Kind, args: &[ast::Arg], pos: ast::Pos) -> Result<Bound<'_>, CompileError> {
    let bound = bind_to(kind.parameters(), kind.name(), args, pos)?;
    Ok(Bound { kind, args: bound })
}

fn data_kind(name: &str) -> Option<DataKind> {
    let member = name.strip_prefix("request.")?;
    DataKind::ALL.into_iter().find(|k| k.name() == member)
}

fn bind_to<'a>(
    parameters: &[&str],
    call: &str,
    args: &'a [ast::Arg],
    pos: ast::Pos,
) -> Result<Vec<Option<&'a ast::Arg>>, CompileError> {
    let mut bound: Vec<Option<&ast::Arg>> = vec![None; parameters.len()];
    // One behind a named one goes to another place in JavaScript.
    let named = args.iter().position(|a| a.name.is_some());
    if let Some(arg) = named.and_then(|n| args[n..].iter().find(|a| a.name.is_none())) {
        return Err(unsupported(
            format!("a positional argument of {call}() after a named one"),
            arg.start,
        ));
    }
    for (i, arg) in args.iter().enumerate() {
        let k = match &arg.name {
            None => i,
            Some(n) => parameters
                .iter()
                .position(|p| *p == n.text)
                .ok_or_else(|| {
                    unsupported(
                        format!("the argument \"{}\" of {call}()", n.text),
                        arg.start,
                    )
                })?,
        };
        match bound.get_mut(k) {
            Some(slot) if slot.is_none() => *slot = Some(arg),
            _ => {
                return Err(unsupported(
                    format!("{call}() with {} arguments", args.len()),
                    pos,
                ))
            }
        }
    }
    Ok(bound)
}

/// `barmerge.gaps_on` / `barmerge.gaps_off` as written.
fn merge_flag(value: &ast::Expr, name: &str) -> Option<bool> {
    let flag = callee_name(value)?;
    match flag.strip_prefix("barmerge.")?.strip_prefix(name)? {
        "_on" => Some(true),
        "_off" => Some(false),
        _ => None,
    }
}
