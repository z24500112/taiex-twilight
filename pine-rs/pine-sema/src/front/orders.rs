// SPDX-License-Identifier: AGPL-3.0-only

//! `validatePineOrderTypes` (`web/src/pine-order-types.ts`): what the checks
//! know of `strategy.long` and `strategy.short` (`strategy_direction`), the
//! `when` of version 4, and where a risk rule may stand.

use std::collections::HashMap;
use std::rc::Rc;

use super::tree::{Id, Lit, Tree, K};
use super::Fail;

const DIRECTION: &str = "strategy_direction";

/// The types of the names seen so far; `None`: one without a known type.
type Names = HashMap<Rc<str>, Option<Rc<str>>>;

/// `expressionType`.
fn type_of(t: &Tree, id: Option<Id>, names: &Names) -> Option<Rc<str>> {
    let n = &t[id?];
    let known = |s: &str| Some(Rc::from(s));
    match n.k {
        K::Literal => match n.lit {
            Lit::Null => None,
            Lit::Bool(_) => known("boolean"),
            Lit::Num(_) => known("number"),
            Lit::Str(_) => known("string"),
        },
        K::Identifier => names.get(&n.name).cloned().flatten(),
        K::MemberExpression => match t.member_names(id?) {
            Some(("strategy", "long" | "short")) => known(DIRECTION),
            _ => None,
        },
        K::ConditionalExpression => {
            let yes = type_of(t, n.b, names);
            yes.filter(|y| type_of(t, n.c, names).as_ref() == Some(y))
        }
        K::BinaryExpression => matches!(
            &*n.name,
            "==" | "!=" | ">" | ">=" | "<" | "<=" | "and" | "or" | "&&" | "||"
        )
        .then(|| Rc::from("bool")),
        _ => None,
    }
}

fn other<T>(message: String) -> Result<T, Fail> {
    Err(Fail::Other(message))
}

struct Walk<'t> {
    t: &'t Tree,
}

pub fn check(t: &Tree) -> Result<(), Fail> {
    Walk { t }.visit(t.root, &mut Names::new(), false)
}

impl Walk<'_> {
    fn reject(&self, value: Option<Id>, names: &Names, place: &str) -> Result<(), Fail> {
        match type_of(self.t, value, names).as_deref() {
            Some(DIRECTION) => other(format!("{place} 不接受策略方向常數 (strategy_direction)")),
            _ => Ok(()),
        }
    }

    fn all(&self, ids: &[Id], names: &mut Names, local: bool) -> Result<(), Fail> {
        ids.iter().try_for_each(|id| self.visit(*id, names, local))
    }

    fn visit(&self, id: Id, names: &mut Names, local: bool) -> Result<(), Fail> {
        let t = self.t;
        let n = &t[id];
        match n.k {
            K::BlockStatement => return self.all(&n.list, &mut names.clone(), true),
            K::ForStatement => {
                let mut scope = names.clone();
                let parts: Vec<Id> = [n.a, n.b, n.c, n.d].into_iter().flatten().collect();
                return self.all(&parts, &mut scope, true);
            }
            K::FunctionDeclaration => {
                let mut scope = names.clone();
                for p in &n.list {
                    let own = match t[*p].k {
                        K::AssignmentPattern => t[*p].a.unwrap_or(*p),
                        _ => *p,
                    };
                    scope.insert(t[own].name.clone(), t[own].var_type.clone());
                }
                return n.b.map_or(Ok(()), |b| self.visit(b, &mut scope, true));
            }
            K::VariableDeclarator => {
                if let Some(init) = n.b {
                    self.visit(init, names, local)?;
                }
                let own = n.a.map(|a| &t[a]);
                let declared = n
                    .var_type
                    .clone()
                    .or_else(|| own.and_then(|o| o.var_type.clone()))
                    .filter(|d| !d.is_empty());
                if let Some(d) = declared.as_ref().filter(|d| &***d != DIRECTION) {
                    self.reject(n.b, names, &format!("{d} 變數"))?;
                }
                if let Some(o) = own.filter(|o| o.k == K::Identifier) {
                    let ty = declared.or_else(|| type_of(t, n.b, names));
                    names.insert(o.name.clone(), ty);
                }
                return Ok(());
            }
            K::AssignmentExpression => {
                if let Some(name) = t.ident_name(n.a) {
                    let ty = names.get(name).cloned().flatten();
                    if ty.is_some_and(|ty| !ty.is_empty() && &*ty != DIRECTION) {
                        self.reject(n.b, names, &format!("變數 {name}"))?;
                    }
                }
            }
            K::IfStatement | K::WhileStatement | K::ConditionalExpression => {
                self.reject(n.a, names, "條件")?;
            }
            K::CallExpression => self.call(id, names, local)?,
            _ => {}
        }
        for (_, child) in t.all_children(id) {
            self.visit(child, names, local)?;
        }
        Ok(())
    }

    fn call(&self, id: Id, names: &Names, local: bool) -> Result<(), Fail> {
        let t = self.t;
        let callee = t[id].a.expect("a callee");
        let c = &t[callee];
        if local && c.k == K::MemberExpression && !c.computed {
            if let Some(("strategy", "risk")) = c.a.and_then(|o| t.member_names(o)) {
                let rule = t.ident_name(c.b).unwrap_or("");
                return other(format!(
                    "Cannot use \"strategy.risk.{rule}\" in local scope"
                ));
            }
        }
        let Some(("strategy", method)) = t.member_names(callee) else {
            return Ok(());
        };
        let when = match method {
            "close" | "cancel" => Some(1),
            "close_all" | "cancel_all" => Some(0),
            "entry" | "order" | "exit" => None,
            _ => return Ok(()),
        };
        let args = &t[id].list;
        let last = args.last().filter(|a| t[**a].k == K::ObjectExpression);
        let named = |name: &str| {
            let properties = &t[*last?].list;
            let p = properties.iter().find(|p| t.key(**p) == name)?;
            t[*p].b
        };
        let positional = |i: usize| {
            let a = args.get(i).copied();
            a.filter(|a| t[*a].k != K::ObjectExpression)
        };
        if named("when").is_some() {
            return other(format!("Pine v6 的 strategy.{method}() 不接受 when 參數"));
        }
        if let Some(i) = when {
            let ty = type_of(t, positional(i), names);
            if matches!(
                ty.as_deref(),
                Some("bool" | "boolean" | "number" | "int" | "float" | DIRECTION)
            ) {
                return other(format!(
                    "Pine v6 的 strategy.{method}() 不接受位置 when 參數"
                ));
            }
        }
        if matches!(method, "entry" | "order") {
            let value = type_of(t, named("direction").or(positional(1)), names);
            if value.is_some_and(|v| !v.is_empty() && &*v != DIRECTION) {
                return other(format!(
                    "strategy.{method}() 的 direction 需要 strategy.long 或 strategy.short"
                ));
            }
        }
        Ok(())
    }
}
