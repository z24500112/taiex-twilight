// SPDX-License-Identifier: AGPL-3.0-only

//! The compile-time front end of the JavaScript engine (DESIGN.md §1.11):
//! its checks run over the tree PineTS's parser builds ([`tree`]), in the
//! engine's order, before anything is lowered. A script it refuses gets the
//! engine's own message; what the checks find out about a script it accepts
//! (constant tints, chosen overloads, inputs, the declaration's settings)
//! goes to the lowering as [`Front`].

pub mod booleans;
mod calls;
mod context;
pub mod declaration;
pub mod inputs;
pub mod link;
mod loops;
pub mod methods;
pub mod names;
mod orders;
pub mod overloads;
mod rules;
mod scopes;
mod shadows;
pub mod tree;
pub mod types;

use std::collections::{HashMap, HashSet};

use pine_syntax::ast::{Pos, Stmt};

pub use booleans::{Plan, Tint};
pub use methods::is_builtin_method_name;

use tree::{Id, Lit, Tree, K};

/// How a check refuses a script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fail {
    /// A `PineTypeError`: `prepare` fails with it, `execute` answers it
    /// alone.
    Type(String),
    /// Any other error of the transpilation: `Failed to transpile …`;
    /// `prepare` answers without the script's settings.
    Other(String),
    /// The script uses what this engine does not support, before a check
    /// this port does not have.
    Unsupported(String, Pos),
}

/// `第 L 行，第 C 欄：message`.
pub fn located(message: &str, at: Option<Pos>) -> String {
    match at {
        Some(p) => format!("第 {} 行，第 {} 欄：{message}", p.line, p.column),
        None => message.to_string(),
    }
}

/// What the checks leave for the lowering. Calls are found by where they
/// start; `Pos` keys are the Rust tree's.
#[derive(Debug, Default)]
pub struct Front {
    pub plot_count: u32,
    /// `color.new` calls written `color._stockTint`.
    pub tints: HashMap<Pos, Tint>,
    /// The plans of the user calls written outside functions.
    pub plans: HashMap<Pos, Plan>,
    /// The color site of a user call inside a function.
    pub sites: HashMap<Pos, u32>,
    /// The carry-if rewrite's declarations, by the name's position.
    pub carry_if: HashSet<Pos>,
    /// The `if`s and the `switch`es that give a bool, `false` where no branch
    /// runs, by where they start.
    pub boolean_blocks: HashSet<Pos>,
    /// Those that give a text: an empty one.
    pub text_blocks: HashSet<Pos>,
    /// The `na` branches written `""`.
    pub empty_strings: HashSet<Pos>,
    /// The field accesses that check their object: where the chain starts
    /// and [`tree::links`].
    pub guards: HashSet<(Pos, u32)>,
    /// How the value of a `request.security` call merges into the chart's
    /// types: `bool`, `string`, or a letter per slot of a tuple (`1`, `s`,
    /// `0`).
    pub merges: HashMap<Pos, String>,
    /// The overload each call of a user function runs (`None`: no name is
    /// overloaded).
    pub calls: Option<overloads::Resolution>,
    pub analysis: inputs::Analysis,
    /// A request of Heikin Ashi within settings: the script ends before its
    /// first bar.
    pub nested_heikin_ashi: bool,
    /// The declarations `x = polyline.all` that take the list of an earlier
    /// one of their scope, by where the value starts: its variable
    /// (`pine-request-rules.ts`: such a list is one, changes and all).
    pub snapshots: HashMap<Pos, std::rc::Rc<str>>,
    /// What the sandbox says of names nothing declares.
    pub undeclared: Option<String>,
    /// The writes to an iterated array nothing reads (`loops.rs`).
    pub pruned: HashSet<Pos>,
    /// Where the calls of a library's function by its alias are: written by the
    /// linker, they have no place of their own, and an error in the function
    /// does not name one.
    pub placeless: HashSet<Pos>,
    /// Where the variables stand that share the name of a built-in one.
    pub renamed: HashSet<Pos>,
    /// Statements of libraries are among the script's.
    pub linked: bool,
}

/// What this engine has of `request` and `ticker`.
const KNOWN_CALLS: &[&str] = &[
    "request.currency_rate()",
    "request.dividends()",
    "request.earnings()",
    "request.economic()",
    "request.financial()",
    "request.footprint()",
    "request.quandl()",
    "request.security()",
    "request.security_lower_tf()",
    "request.splits()",
    "ticker.heikinashi()",
    "ticker.inherit()",
    "ticker.kagi()",
    "ticker.linebreak()",
    "ticker.modify()",
    "ticker.new()",
    "ticker.pointfigure()",
    "ticker.renko()",
    "ticker.standard()",
];

/// The checks of a script with imports without its libraries: the JavaScript
/// engine reads its settings that way, whatever becomes of it with them.
pub fn alone(body: &[Stmt]) -> Result<inputs::Analysis, Fail> {
    let mut t = Tree::build(body);
    booleans::resolve(&mut t, 0)?;
    calls::check(&mut t)?;
    overloads::resolve(&mut t)?;
    orders::check(&t)?;
    check_string_repeats(&t)?;
    check_study_timeframe(&t)?;
    rules::check(&t, None)?;
    shadows::resolve(&mut t)?;
    inputs::analyze(&mut t)
}

/// Runs every check of the front end; with the script's statements and those of
/// the libraries it uses, where it imports any.
pub fn check(body: &[Stmt], sources: &link::Sources) -> Result<(Front, Option<Vec<Stmt>>), Fail> {
    let mut t = Tree::build(body);
    let mut notes = booleans::resolve(&mut t, 0)?;
    let mut linked = None;
    let mut placeless = HashSet::new();
    if !link::imports_of(body).is_empty() {
        let mut linker = link::Linker::new(sources);
        // What is checked of a library alone.
        let mut file = 0;
        let mut library = |t: &mut Tree, path: &str| {
            file += 1;
            notes.add(booleans::resolve(t, file)?);
            check_string_repeats(t)?;
            let dynamic = rules::check(t, Some(path))?.dynamic;
            for id in t[t.root].list.clone() {
                t[id].library = true;
                if t[id].k == K::FunctionDeclaration {
                    t[id].request_mode = Some(dynamic);
                }
            }
            Ok(())
        };
        linked = Some(linker.link(&mut t, body, &mut library)?);
        placeless = std::mem::take(&mut linker.placeless);
    }
    let at = |t: &Tree, id: Id| t[id].at;
    let mut front = Front {
        plot_count: notes.plot_count,
        placeless,
        linked: linked.is_some(),
        ..Front::default()
    };
    for (id, tint) in &notes.tints {
        front.tints.insert(at(&t, *id), *tint);
    }
    for (id, (_, plan)) in &notes.plans {
        front.plans.insert(at(&t, *id), plan.clone());
    }
    for (id, site) in &notes.sites {
        front.sites.insert(at(&t, *id), *site);
    }
    let positions = |ids: &HashSet<Id>| ids.iter().map(|id| at(&t, *id)).collect();
    front.carry_if = positions(&notes.carry_if);
    front.boolean_blocks = positions(&notes.boolean_blocks);
    front.text_blocks = positions(&notes.text_blocks);
    front.empty_strings = positions(&notes.empty_strings);
    front.guards = notes
        .guards
        .iter()
        .map(|id| (at(&t, *id), t.links(*id)))
        .collect();
    for (id, merge) in &notes.merges {
        front.merges.insert(at(&t, *id), merge.clone());
    }
    calls::check(&mut t)?;
    front.calls = overloads::resolve(&mut t)?;
    // `stockValidateOrderTypes`: the checks of `strategy.*`.
    orders::check(&t)?;
    check_string_repeats(&t)?;
    check_study_timeframe(&t)?;
    let found = rules::check(&t, None)?;
    front.nested_heikin_ashi = found.nested_heikin_ashi;
    front.snapshots = found.snapshots;
    front.renamed = shadows::resolve(&mut t)?;
    if let Some((name, at)) = first_member(&t, &["request", "ticker"], KNOWN_CALLS) {
        return Err(Fail::Unsupported(name, at));
    }
    front.analysis = inputs::analyze(&mut t)?;
    front.pruned = loops::pruned(&t);
    // `true := x`: an error of the JavaScript parser at a position of the
    // generated code (`Assigning to rvalue (4:0)`), before any name is
    // looked up.
    for id in nodes(&t) {
        let target = match (t[id].k, t[id].a) {
            (K::AssignmentExpression, Some(target)) => target,
            _ => continue,
        };
        if !matches!(
            t[target].k,
            K::Identifier | K::MemberExpression | K::ArrayPattern
        ) {
            let at = t.start_pos(target).or(t.start_pos(id));
            return Err(Fail::Unsupported(
                "assigning to this expression".into(),
                at.unwrap_or_default(),
            ));
        }
    }
    match names::check(&t) {
        names::Undeclared::None => {}
        names::Undeclared::Refused(message) => front.undeclared = Some(message),
        names::Undeclared::Unknown(name, at) => return Err(Fail::Unsupported(name, at)),
    }
    Ok((front, linked))
}

/// Every node, parents first, shared ones once.
fn nodes(t: &Tree) -> Vec<Id> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut stack = vec![t.root];
    while let Some(id) = stack.pop() {
        if !seen.insert(id) {
            continue;
        }
        out.push(id);
        stack.extend(t.all_children(id).into_iter().rev().map(|(_, c)| c));
    }
    out
}

/// The first `namespace.member` of one of the namespaces that no user name
/// hides, as `namespace.member()` for a call; `allowed` ones pass.
fn first_member(t: &Tree, namespaces: &[&str], allowed: &[&str]) -> Option<(String, Pos)> {
    let all = nodes(t);
    let declared = |name: &str| {
        all.iter().any(|id| {
            let n = &t[*id];
            match n.k {
                K::VariableDeclarator | K::FunctionDeclaration => {
                    t.ident_name(n.a) == Some(name)
                        || n.k == K::FunctionDeclaration
                            && n.list.iter().any(|p| {
                                t.ident_name(Some(*p)) == Some(name)
                                    || t.ident_name(t[*p].a) == Some(name)
                            })
                }
                _ => false,
            }
        })
    };
    // The callees of allowed calls.
    let mut passed = HashSet::new();
    for id in &all {
        let n = &t[*id];
        let (member, call) = match n.k {
            K::CallExpression => (n.a.expect("a callee"), true),
            K::MemberExpression => (*id, false),
            _ => continue,
        };
        let Some((object, property)) = t.member_names(member) else {
            continue;
        };
        if namespaces.contains(&object) && !declared(object) {
            let at = t.start_pos(member).unwrap_or_default();
            let name = if call {
                format!("{object}.{property}()")
            } else {
                format!("\"{object}.{property}\"")
            };
            // Parents come first: a call before its callee.
            if passed.contains(&member) {
                continue;
            }
            if allowed.contains(&name.as_str()) {
                passed.insert(member);
                continue;
            }
            return Some((name, at));
        }
    }
    None
}

/// `stockValidatePineStrings` (`web/pine-strings-build.ts:127-153`, §4
/// T112): a `str.repeat` whose `repeat` — the named argument, else the
/// second positional — is a negative number literal or `-literal` is
/// CE10039, without a position, in functions never called and field
/// defaults too.
fn check_string_repeats(t: &Tree) -> Result<(), Fail> {
    for id in nodes(t) {
        let n = &t[id];
        if n.k != K::CallExpression
            || t.member_names(n.a.expect("a callee")) != Some(("str", "repeat"))
        {
            continue;
        }
        let named = t.named(&n.list).and_then(|o| {
            t[o].list
                .iter()
                .find(|p| t.key(**p) == "repeat")
                .and_then(|p| t[*p].b)
        });
        let positional = n
            .list
            .get(1)
            .copied()
            .filter(|a| t[*a].k != K::ObjectExpression);
        let value = named.or(positional).and_then(|v| {
            let v = &t[v];
            match (&v.k, &v.lit) {
                (K::Literal, Lit::Num(x)) => Some(*x),
                (K::UnaryExpression, _) if &*v.name == "-" => match v.a.map(|a| &t[a]) {
                    Some(x) if x.k == K::Literal => match &x.lit {
                        Lit::Num(x) => Some(-x),
                        _ => None,
                    },
                    _ => None,
                },
                _ => None,
            }
        });
        if value.is_some_and(|v| v < 0.0) {
            return Err(Fail::Type(
                "The \"str.repeat()\" function cannot have a negative \"repeat\" value. Use a positive value in the function call. (CE10039)".into(),
            ));
        }
    }
    Ok(())
}

/// `validateStudyTimeframe` (`web/src/pine-study-timeframe.ts:85-117`).
fn check_study_timeframe(t: &Tree) -> Result<(), Fail> {
    let mut declares = false;
    let mut effect: Option<String> = None;
    for id in nodes(t) {
        let n = &t[id];
        if n.k != K::CallExpression {
            continue;
        }
        let callee = n.a.expect("a callee");
        if t.ident_name(Some(callee)) == Some("indicator") {
            let named = t.named(&n.list);
            let find = |name: &str| {
                named.and_then(|o| t[o].list.iter().copied().find(|p| t.key(*p) == name))
            };
            let positional = n.list.len() - usize::from(named.is_some());
            let timeframe = find("timeframe").is_some() || positional > 7;
            declares |= timeframe;
            if let (Some(gaps), false) = (find("timeframe_gaps"), timeframe) {
                let value = t[gaps].b.expect("a value");
                return Err(Fail::Type(located(
                    "\"timeframe_gaps\" has no effect because the \"indicator()\" call has no \"timeframe\" argument (CE10063)",
                    t[value].argument_start,
                )));
            }
        }
        if t.ident_name(Some(callee)) == Some("alert") {
            effect = Some("alert()".into());
        }
        if let Some((
            object @ ("line" | "linefill" | "box" | "label" | "polyline" | "table"),
            "new",
        )) = t.member_names(callee)
        {
            effect = Some(format!("{object}.new()"));
        }
    }
    match effect {
        Some(effect) if declares => Err(Fail::Other(format!(
            "indicator() 指定 timeframe 時不可呼叫 {effect}"
        ))),
        _ => Ok(()),
    }
}

/// Whether the generated program has a name of its own like this one.
pub fn is_context_name(name: &str) -> bool {
    context::CONTEXT_NAMES.binary_search(&name).is_ok()
}
