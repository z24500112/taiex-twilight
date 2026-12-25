// SPDX-License-Identifier: AGPL-3.0-only

//! `footprint.*` and `volume_row.*`: what reads the objects that
//! `request.footprint()` gives (`pine-std/src/footprint.rs`), as functions and
//! as methods. They only read, so each is evaluated where it stands.

use pine_std::Ty;
use pine_syntax::ast::{self, ExprKind, Pos};
use pine_vm::ir::{DataKind, Expr};
use pine_vm::object::{FOOTPRINT, VOLUME_ROW};

use crate::lower::{callee_name, unsupported, Cx, Lowering};
use crate::CompileError;

/// Which type a member is one of, and what it gives.
fn member(udt: u32, name: &str) -> Option<Ty> {
    Some(match (udt, name) {
        (_, "buy_volume" | "sell_volume" | "total_volume" | "delta") => Ty::Float,
        (FOOTPRINT, "rows") => Ty::Array(pine_std::Elem::Udt(VOLUME_ROW)),
        (FOOTPRINT, "poc" | "vah" | "val" | "get_row_by_price") => Ty::Udt(VOLUME_ROW),
        (VOLUME_ROW, "up_price" | "down_price") => Ty::Float,
        (VOLUME_ROW, "has_buy_imbalance" | "has_sell_imbalance") => Ty::Bool,
        _ => return None,
    })
}

fn space(udt: u32) -> &'static str {
    match udt {
        FOOTPRINT => "footprint",
        _ => "volume_row",
    }
}

impl Lowering {
    /// `footprint.poc(id)`, `id.poc()`.
    pub(crate) fn footprint_method(
        &mut self,
        object: &ast::Expr,
        name: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
    ) -> Result<Option<(Expr, Ty)>, CompileError> {
        if member(FOOTPRINT, name).is_none() && member(VOLUME_ROW, name).is_none() {
            return Ok(None);
        }
        let of_space = match &object.pinets_node().kind {
            ExprKind::Ident { name, .. } if !self.hides(name) => match name.as_str() {
                "footprint" => Some(FOOTPRINT),
                "volume_row" => Some(VOLUME_ROW),
                _ => None,
            },
            _ => None,
        };
        if let Some(udt) = of_space {
            let Some((id, rest)) = args.split_first() else {
                return Err(unsupported(format!("{}.{name}() of none", space(udt)), pos));
            };
            if id.name.is_some() {
                return Err(unsupported(
                    format!("{}.{name}() with named arguments", space(udt)),
                    pos,
                ));
            }
            return self
                .footprint_read(udt, &id.value, name, rest, cx, pos)
                .map(Some);
        }
        let Some(udt) = self.footprint_type(object) else {
            return Ok(None);
        };
        if self.funcs.is_method(name) {
            return Err(unsupported(
                format!(
                    "{name}() of a {}, beside a method of the script",
                    space(udt)
                ),
                pos,
            ));
        }
        self.footprint_read(udt, object, name, args, cx, pos)
            .map(Some)
    }

    /// The type of a receiver, where it is one of the two.
    fn footprint_type(&self, e: &ast::Expr) -> Option<u32> {
        if let Some(udt) = self.udt_of(e) {
            return Some(udt).filter(|u| crate::udt::is_footprint(*u));
        }
        // Not the history of a field (`t.r[1].up_price()`): the JavaScript engine
        // finds no method there and gives `undefined` (§4 T236).
        let ExprKind::Call { callee, args, .. } = &e.pinets_node().kind else {
            return None;
        };
        if self.data_kind(callee) == Some(DataKind::Footprint) {
            return Some(FOOTPRINT);
        }
        let ExprKind::Member { object, property } = &callee.pinets_node().kind else {
            return None;
        };
        let given = |udt: u32, name: &str| match member(udt, name)? {
            Ty::Udt(udt) => Some(udt),
            _ => None,
        };
        // `f.poc().delta()`, `footprint.poc(f).delta()`, `f.rows().get(0).delta()`.
        match callee_name(object).as_deref() {
            Some("footprint") if !self.hides("footprint") => return given(FOOTPRINT, property),
            _ => {}
        }
        let elements = matches!(property.as_str(), "get" | "first" | "last");
        if elements && args.len() < 2 {
            if let ExprKind::Call { callee, args, .. } = &object.pinets_node().kind {
                if let ExprKind::Member { object, property } = &callee.pinets_node().kind {
                    let rows = property == "rows"
                        && (self.footprint_type(object) == Some(FOOTPRINT)
                            || args.len() == 1
                                && callee_name(object).as_deref() == Some("footprint"));
                    return rows.then_some(VOLUME_ROW);
                }
            }
            return None;
        }
        given(self.footprint_type(object)?, property)
    }

    fn footprint_read(
        &mut self,
        udt: u32,
        object: &ast::Expr,
        name: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
    ) -> Result<(Expr, Ty), CompileError> {
        let full = format!("{}.{name}", space(udt));
        let gives = member(udt, name).ok_or_else(|| unsupported(format!("{full}()"), pos))?;
        let refused = |what: &str| Err(unsupported(format!("{full}() {what}"), pos));
        if cx.header {
            return refused("here");
        }
        let (receiver, ty) = self.expr(object, cx)?;
        if ty != Ty::Udt(udt) {
            return refused("of this value");
        }
        let mut values = vec![receiver];
        match (name, args) {
            ("get_row_by_price", [price]) if price.name.is_none() => {
                let (price, ty) = self.in_a_return(|me| me.expr(&price.value, cx))?;
                if !ty.is_numeric() {
                    return refused("with this price");
                }
                values.push(price);
            }
            ("get_row_by_price", _) => return refused("with these arguments"),
            (_, []) => {}
            _ => return refused("with arguments"),
        }
        let site = self.site(&full, String::new(), Vec::new(), pos.line);
        let call = Expr::Call {
            f: pine_std::footprint::read,
            site,
            args: values,
        };
        Ok((call, gives))
    }
}
