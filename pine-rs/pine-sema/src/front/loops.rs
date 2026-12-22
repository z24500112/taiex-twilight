// SPDX-License-Identifier: AGPL-3.0-only

//! `prunePineLoopWrites` (`web/src/pine-loop-writes.ts`, DESIGN.md §4 T51):
//! a `for … in` of the script body reads the array's incoming value;
//! TradingView drops a standalone write to that array (`push`, `pop`, `set`
//! of names and literals) when nothing afterwards reads it. Such a statement
//! is put in an `if false`, so that its arguments are still checked.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::Pos;

use super::tree::{Id, Tree, K};

#[derive(Default)]
struct Lifetime {
    escaped: bool,
    last_read: i64,
}

struct Candidate {
    /// Where the statement's call starts.
    statement: Pos,
    array: usize,
    at: i64,
}

struct Method {
    name: Rc<str>,
    receiver: Option<Id>,
    args: Vec<Id>,
}

/// The arguments a pruned write takes.
fn mutation(name: &str) -> Option<usize> {
    match name {
        "push" => Some(1),
        "pop" => Some(0),
        "set" => Some(2),
        _ => None,
    }
}

fn atom(t: &Tree, id: Id) -> bool {
    matches!(t[id].k, K::Literal | K::Identifier)
}

fn is_for_in(t: &Tree, id: Id) -> bool {
    t[id].k == K::ForStatement && t[id].for_in
}

/// `node.init.declarations[0].init`.
fn iterable(t: &Tree, id: Id) -> Option<Id> {
    t[*t[t[id].a?].list.first()?].b
}

fn method(t: &Tree, call: Id) -> Option<Method> {
    let n = &t[call];
    if n.k != K::CallExpression {
        return None;
    }
    let member = &t[n.a?];
    if member.k != K::MemberExpression || member.computed {
        return None;
    }
    let object = member.a?;
    let own = t.ident_name(Some(object))?;
    let name = t[member.b?].name.clone();
    Some(if own == "array" {
        Method {
            name,
            receiver: n.list.first().copied(),
            args: n.list.iter().skip(1).copied().collect(),
        }
    } else {
        Method {
            name,
            receiver: Some(object),
            args: n.list.clone(),
        }
    })
}

/// `walk`: every node once, parents first, with its parent and key.
fn walk(
    t: &Tree,
    id: Id,
    parent: Option<(Id, &'static str)>,
    seen: &mut HashSet<Id>,
    visit: &mut impl FnMut(Id, Option<(Id, &'static str)>),
) {
    if !seen.insert(id) {
        return;
    }
    visit(id, parent);
    for (key, child) in t.all_children(id) {
        walk(t, child, Some((id, key)), seen, visit);
    }
}

/// The statements to put in an `if false`, by where their call starts.
pub fn pruned(t: &Tree) -> HashSet<Pos> {
    let body = t[t.root].list.clone();
    if !body.iter().any(|id| is_for_in(t, *id)) {
        return HashSet::new();
    }
    let mut counts: HashMap<Rc<str>, u32> = HashMap::new();
    fn declare(t: &Tree, id: Option<Id>, counts: &mut HashMap<Rc<str>, u32>) {
        let Some(id) = id else { return };
        match t[id].k {
            K::Identifier => *counts.entry(t[id].name.clone()).or_default() += 1,
            K::ArrayPattern => t[id].list.iter().for_each(|e| declare(t, Some(*e), counts)),
            _ => {}
        }
    }
    walk(t, t.root, None, &mut HashSet::new(), &mut |id, _| {
        let n = &t[id];
        match n.k {
            K::VariableDeclarator => declare(t, n.a, &mut counts),
            K::FunctionDeclaration => {
                declare(t, n.a, &mut counts);
                for p in &n.list {
                    let p = if t[*p].k == K::AssignmentPattern {
                        t[*p].a
                    } else {
                        Some(*p)
                    };
                    declare(t, p, &mut counts);
                }
            }
            _ => {}
        }
    });
    if counts.contains_key("array") {
        return HashSet::new();
    }
    let mut lifetimes: Vec<Lifetime> = Vec::new();
    let mut arrays: HashMap<Rc<str>, usize> = HashMap::new();
    let mut ignored: HashSet<Id> = HashSet::new();
    // One-line functions that only write to an array parameter: the
    // parameter's rank and their number of parameters.
    let mut helpers: HashMap<Rc<str>, (usize, usize)> = HashMap::new();
    for top in &body {
        let n = &t[*top];
        if n.k == K::FunctionDeclaration {
            if let Some((name, helper)) = write_helper(t, *top, &counts) {
                helpers.insert(name, helper);
            }
        }
        if n.k != K::VariableDeclaration || &*n.name != "let" {
            continue;
        }
        for d in &n.list {
            let (Some(id), Some(init)) = (t[*d].a, t[*d].b) else {
                continue;
            };
            let name = &t[id].name;
            if t[id].k != K::Identifier || counts.get(name) != Some(&1) {
                continue;
            }
            let made = t[init].k == K::CallExpression
                && t[init]
                    .a
                    .and_then(|c| t.member_names(c))
                    .is_some_and(|(space, m)| {
                        space == "array"
                            && (matches!(m, "from" | "__from_int" | "new")
                                || m.strip_prefix("new_").is_some_and(|r| !r.is_empty()))
                    });
            if made {
                lifetimes.push(Lifetime {
                    escaped: false,
                    last_read: -1,
                });
                arrays.insert(name.clone(), lifetimes.len() - 1);
                ignored.insert(id);
            } else if t[init].k == K::Identifier {
                if let Some(&same) = arrays.get(&t[init].name) {
                    arrays.insert(name.clone(), same);
                    ignored.insert(id);
                    ignored.insert(init);
                }
            }
        }
    }
    if arrays.is_empty() {
        return HashSet::new();
    }
    let of = |id: Option<Id>| {
        let id = id?;
        (t[id].k == K::Identifier)
            .then(|| arrays.get(&t[id].name).copied())
            .flatten()
    };
    let mut candidates: Vec<Candidate> = Vec::new();
    for (index, top) in body.iter().enumerate() {
        let at = 2 * index as i64 + 1;
        let function = t[*top].k == K::FunctionDeclaration;
        let iterated = is_for_in(t, *top).then(|| of(iterable(t, *top))).flatten();
        let mut standalone: HashSet<Id> = HashSet::new();
        if iterated.is_some() {
            discarded(t, t[*top].d, &mut standalone);
        }
        let mut recognized: HashSet<Id> = HashSet::new();
        walk(t, *top, None, &mut HashSet::new(), &mut |id, parent| {
            let n = &t[id];
            if is_for_in(t, id) {
                let source = iterable(t, id);
                if let (Some(array), false) = (of(source), function) {
                    recognized.insert(source.expect("an iterable"));
                    let read = if id == *top { at - 1 } else { at };
                    let life = &mut lifetimes[array];
                    life.last_read = life.last_read.max(read);
                }
            }
            if n.k == K::CallExpression {
                let op = method(t, id);
                let helper =
                    n.a.and_then(|c| t.ident_name(Some(c)))
                        .and_then(|name| helpers.get(name));
                let target = match &op {
                    Some(op) if op.receiver.is_some() => op.receiver,
                    _ => helper.and_then(|(rank, _)| n.list.get(*rank).copied()),
                };
                if let (Some(array), Some(target), false) = (of(target), target, function) {
                    let mutator = match &op {
                        Some(op) => mutation(&op.name) == Some(op.args.len()),
                        None => helper.is_some_and(|(_, arity)| n.list.len() == *arity),
                    };
                    let query = op
                        .as_ref()
                        .is_some_and(|o| matches!(&*o.name, "size" | "get" | "first" | "last"));
                    if mutator || query {
                        recognized.insert(target);
                        let args = op.as_ref().map_or(&n.list, |o| &o.args);
                        if mutator
                            && standalone.contains(&id)
                            && Some(array) == iterated
                            && args.iter().all(|a| atom(t, *a))
                        {
                            candidates.push(Candidate {
                                statement: n.at,
                                array,
                                at,
                            });
                        } else {
                            let life = &mut lifetimes[array];
                            life.last_read = life.last_read.max(at);
                        }
                    }
                }
            }
            if n.k == K::Identifier && !ignored.contains(&id) && !recognized.contains(&id) {
                if let Some(&array) = arrays.get(&n.name) {
                    let property = parent.is_some_and(|(p, key)| {
                        t[p].k == K::MemberExpression && !t[p].computed && key == "property"
                            || t[p].k == K::Property && key == "key"
                    });
                    if !property {
                        lifetimes[array].escaped = true;
                    }
                }
            }
        });
    }
    candidates
        .into_iter()
        .filter(|c| {
            let life = &lifetimes[c.array];
            !life.escaped && life.last_read < c.at
        })
        .map(|c| c.statement)
        .collect()
}

/// The calls that are statements of a loop's body or of its `if` blocks.
fn discarded(t: &Tree, block: Option<Id>, standalone: &mut HashSet<Id>) {
    let Some(block) = block else { return };
    if t[block].k != K::BlockStatement {
        return;
    }
    for s in &t[block].list {
        let n = &t[*s];
        match (n.k, n.a) {
            (K::ExpressionStatement, Some(e)) if t[e].k == K::CallExpression => {
                standalone.insert(e);
            }
            (K::IfStatement, _) if !n.returns_value => {
                discarded(t, n.b, standalone);
                discarded(t, n.c, standalone);
            }
            _ => {}
        }
    }
}

type Helper = (Rc<str>, (usize, usize));

fn write_helper(t: &Tree, function: Id, counts: &HashMap<Rc<str>, u32>) -> Option<Helper> {
    let n = &t[function];
    let name = &t[n.a?].name;
    if n.is_method || t[n.a?].is_method || counts.get(name) != Some(&1) {
        return None;
    }
    let [tail] = t[n.b?].list[..] else {
        return None;
    };
    if t[tail].k != K::ReturnStatement {
        return None;
    }
    let op = method(t, t[tail].a?)?;
    let receiver = t.ident_name(op.receiver)?;
    if mutation(&op.name) != Some(op.args.len()) || n.list.iter().any(|p| t[*p].k != K::Identifier)
    {
        return None;
    }
    let rank = n.list.iter().position(|p| {
        let ty = t[*p].var_type.as_deref().unwrap_or("");
        &*t[*p].name == receiver && (ty.starts_with("array<") || ty.ends_with("[]"))
    })?;
    let known = |a: &Id| {
        t[*a].k == K::Literal
            || t[*a].k == K::Identifier && n.list.iter().any(|p| t[*p].name == t[*a].name)
    };
    op.args
        .iter()
        .all(known)
        .then(|| (name.clone(), (rank, n.list.len())))
}
