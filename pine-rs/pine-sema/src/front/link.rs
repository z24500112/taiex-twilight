// SPDX-License-Identifier: AGPL-3.0-only
//
// Port of PineTS 0.13.1 `src/transpiler/pineToJS/linker.ts` (Copyright (C)
// 2026 LuxAlgo).

//! Links the libraries a script imports into it (DESIGN.md §1.17): each
//! library is parsed and checked on its own, its top-level functions, types,
//! enums and variables get the prefix `user$name$version$`, and those the
//! script reaches, directly or through one another, go into the script's body
//! where its first `import` stands. Nothing of the script's own names changes;
//! `lib.f(x)`, `lib.T`, `lib.E.m` get the names of what they mean.
//!
//! The linker works by names, as the original: what a declaration of a library
//! names is looked up among the library's, unless a parameter or a variable of
//! the function has the name. It runs twice, over the tree of the checks
//! ([`Linker::link`]) and over the syntax tree the lowering reads
//! ([`Rewrite`]), by the same tables.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::{
    self, Else, ElseExpr, Expr, ExprKind, GenericToken, Import, Pos, Stmt, StmtKind,
};

use super::context::CONTEXT_NAMES;
use super::methods::is_builtin_method_name;
use super::tree::{Id, Tree, K};
use super::Fail;

/// The sources of the libraries a script needs, by path; `None`: the host has
/// none of it (`null`), which only what uses it notices.
pub type Sources = HashMap<String, Option<String>>;

type ModuleId = usize;

/// What a declaration (or the script) uses of the libraries' declarations.
#[derive(Clone)]
enum Ref {
    Decl(ModuleId, String),
    /// `via` of a library that could not be found.
    Missing {
        path: String,
        via: String,
        from: ModuleId,
    },
}

struct Decl {
    node: Id,
    /// The statement of [`Module::body`].
    stmt: usize,
    edges: Vec<Ref>,
    /// The names a function's parameters and variables hide.
    shadow: HashSet<Rc<str>>,
}

enum Imported {
    Module(ModuleId),
    Missing(String),
}

/// The aliases of a script or a library, in the order written.
#[derive(Default)]
struct Imports(Vec<(String, Imported)>);

impl Imports {
    fn get(&self, alias: &str) -> Option<&Imported> {
        self.0.iter().find(|(a, _)| a == alias).map(|(_, m)| m)
    }
}

#[derive(Default)]
struct Module {
    path: String,
    prefix: String,
    /// The top-level statements, sequences laid out flat.
    body: Vec<Stmt>,
    decls: Vec<Decl>,
    by_key: HashMap<String, Vec<usize>>,
    exported: HashSet<String>,
    functions: HashMap<String, String>,
    types: HashMap<String, String>,
    enums: HashMap<String, String>,
    globals: HashMap<String, String>,
    methods: HashSet<String>,
    /// The methods with a prefix: neither exported nor named like a built-in
    /// one.
    method_renames: HashMap<String, String>,
    imports: Imports,
}

/// What the checks of a library are, run over the tree with its root in the
/// place of the script's.
pub type Checks<'c> = &'c mut dyn FnMut(&mut Tree, &str) -> Result<(), Fail>;

pub struct Linker<'s> {
    sources: &'s Sources,
    modules: Vec<Module>,
    by_path: HashMap<String, ModuleId>,
    loading: Vec<String>,
    prefixes: HashSet<String>,
    imports: Imports,
    /// The texts parsed so far ([`Pos::file`]).
    files: u16,
    /// Where the calls `lib.f(…)` of a function are: the callee the linker made
    /// has no position, so an error in the function does not name the place of
    /// the call.
    pub placeless: HashSet<Pos>,
}

/// A scope of names (`Gm`): the script's (`module` none) or a declaration's.
#[derive(Clone, Copy)]
struct Place<'p> {
    module: Option<ModuleId>,
    shadow: &'p HashSet<Rc<str>>,
}

/// `iS`: the namespaces and functions of the context.
fn is_namespace(name: &str) -> bool {
    const PRICES: &[&str] = &[
        "close",
        "closeTime",
        "high",
        "hl2",
        "hlc3",
        "hlcc4",
        "low",
        "ohlc4",
        "open",
        "openTime",
        "volume",
    ];
    CONTEXT_NAMES.binary_search(&name).is_ok() && !PRICES.contains(&name)
}

/// The import statements of a script.
pub fn imports_of(body: &[Stmt]) -> Vec<&Import> {
    fn import(s: &Stmt) -> Option<&Import> {
        match &s.kind {
            StmtKind::Import(i) => Some(i),
            _ => None,
        }
    }
    body.iter().filter_map(import).collect()
}

impl<'s> Linker<'s> {
    pub fn new(sources: &'s Sources) -> Linker<'s> {
        Linker {
            sources,
            modules: Vec::new(),
            by_path: HashMap::new(),
            loading: Vec::new(),
            prefixes: HashSet::new(),
            imports: Imports::default(),
            files: 0,
            placeless: HashSet::new(),
        }
    }

    /// `link`: puts what the script reaches into the tree and gives the
    /// syntax tree of the whole.
    pub fn link(
        &mut self,
        t: &mut Tree,
        body: &[Stmt],
        checks: Checks<'_>,
    ) -> Result<Vec<Stmt>, Fail> {
        self.imports = self.load_imports(t, &imports_of(body), None, checks)?;
        let root = t.root;
        let list = t[root].list.clone();
        let first = list.iter().position(|s| t[*s].k == K::ImportDeclaration);
        let first = first.expect("an import");
        let kept: Vec<Id> = list
            .into_iter()
            .filter(|s| t[*s].k != K::ImportDeclaration)
            .collect();
        let none = HashSet::new();
        let place = Place {
            module: None,
            shadow: &none,
        };
        let (mut refs, mut seen) = (Vec::new(), HashSet::new());
        for s in &kept {
            self.visit(t, Some(*s), place, &mut refs, &mut seen)?;
        }
        let reached = self.reach(refs)?;
        let order = self.emitted(&reached);
        let mut nodes = kept;
        let made = order.iter().map(|(m, d)| self.modules[*m].decls[*d].node);
        nodes.splice(first..first, made);
        t[root].list = nodes;

        let rewrite = Rewrite {
            linker: self,
            place,
        };
        let mut own: Vec<Stmt> = Vec::new();
        for s in body {
            if !matches!(s.kind, StmtKind::Import(_)) {
                let mut s = s.clone();
                rewrite.stmt(&mut s);
                own.push(s);
            }
        }
        let libraries: Vec<Stmt> = order
            .iter()
            .map(|(m, d)| self.declaration(*m, *d))
            .collect::<Result<_, _>>()?;
        own.splice(first..first, libraries);
        Ok(own)
    }

    fn load_imports(
        &mut self,
        t: &mut Tree,
        list: &[&Import],
        of: Option<&str>,
        checks: Checks<'_>,
    ) -> Result<Imports, Fail> {
        let mut out = Imports::default();
        for i in list {
            if out.get(&i.alias).is_some() {
                let place = of.map_or(String::new(), |p| format!(" in library \"{p}\""));
                return Err(Fail::Other(format!(
                    "Duplicate import alias \"{}\"{place}",
                    i.alias
                )));
            }
            let module = match self.load(t, i, checks)? {
                Some(m) => Imported::Module(m),
                None => Imported::Missing(i.path.clone()),
            };
            out.0.push((i.alias.clone(), module));
        }
        Ok(out)
    }

    fn load(
        &mut self,
        t: &mut Tree,
        import: &Import,
        checks: Checks<'_>,
    ) -> Result<Option<ModuleId>, Fail> {
        let path = &import.path;
        if let Some(m) = self.by_path.get(path) {
            return Ok(Some(*m));
        }
        let Some(Some(source)) = self.sources.get(path) else {
            return Ok(None);
        };
        if self.loading.contains(path) {
            let mut chain = self.loading.clone();
            chain.push(path.clone());
            return Err(Fail::Other(format!(
                "Circular library import: {}",
                chain.join(" -> ")
            )));
        }
        self.loading.push(path.clone());
        let module = self.parse(t, import, source, checks)?;
        self.loading.pop();
        self.by_path.insert(path.clone(), module);
        Ok(Some(module))
    }

    /// `parseLibrary`.
    fn parse(
        &mut self,
        t: &mut Tree,
        import: &Import,
        source: &str,
        checks: Checks<'_>,
    ) -> Result<ModuleId, Fail> {
        let path = &import.path;
        let refuse = |what: String| Err(Fail::Other(what));
        self.files += 1;
        let file = self.files;
        match crate::detect_version(source) {
            Some(6) => {}
            None => return refuse(format!("Library \"{path}\": missing //@version annotation")),
            Some(v) if v < 5 => {
                return refuse(format!(
                    "Library \"{path}\": Pine Script version {v} is not supported"
                ))
            }
            Some(v) => {
                return Err(Fail::Unsupported(
                    format!("a library of Pine Script version {v}"),
                    Pos::new(1, 1),
                ))
            }
        }
        let tree = match pine_syntax::parse_library(source, file) {
            Ok(tree) => tree,
            Err(e) => {
                return refuse(format!("Failed to parse library \"{path}\": {}", e.text));
            }
        };
        let root = t.add(&tree.body);
        let mut body = Vec::new();
        let mut nodes = Vec::new();
        flatten(t, &tree.body, &t[root].list.clone(), &mut body, &mut nodes);
        let declares = |s: &Stmt| match &s.kind {
            StmtKind::Expr(e) => match &e.pinets_node().kind {
                ExprKind::Call { callee, .. } => {
                    callee.pinets_ident().as_deref() == Some("library")
                }
                _ => false,
            },
            _ => false,
        };
        if !body.iter().any(declares) {
            return refuse(format!(
                "\"{path}\" is not a library: its source has no library() declaration"
            ));
        }
        let own = std::mem::replace(&mut t.root, root);
        checks(t, path)?;
        t.root = own;

        let mut m = Module {
            path: path.clone(),
            prefix: self.prefix_for(import),
            ..Module::default()
        };
        m.imports = self.load_imports(t, &imports_of(&body), Some(path), checks)?;
        for (i, (s, node)) in body.iter().zip(&nodes).enumerate() {
            let prefixed = |name: &str| format!("{}{name}", m.prefix);
            let (keys, exported): (Vec<String>, bool) = match &s.kind {
                StmtKind::Function(f) => {
                    let name = &f.name.text;
                    let kind = if f.method {
                        m.methods.insert(name.clone());
                        "m"
                    } else {
                        m.functions.insert(name.clone(), prefixed(name));
                        "f"
                    };
                    (vec![format!("{kind}:{name}")], f.exported)
                }
                StmtKind::Type(d) => {
                    let name = &d.name.text;
                    m.types.insert(name.clone(), prefixed(name));
                    (vec![format!("t:{name}")], d.exported)
                }
                StmtKind::Enum(d) => {
                    let name = &d.name.text;
                    m.enums.insert(name.clone(), prefixed(name));
                    (vec![format!("e:{name}")], d.exported)
                }
                StmtKind::VarDecl(_) | StmtKind::Tuple(_) => {
                    let names = declared(s);
                    for name in &names {
                        m.globals.insert(name.clone(), prefixed(name));
                    }
                    (names.iter().map(|n| format!("g:{n}")).collect(), false)
                }
                _ => continue,
            };
            let index = m.decls.len();
            m.decls.push(Decl {
                node: *node,
                stmt: i,
                edges: Vec::new(),
                shadow: HashSet::new(),
            });
            for key in keys {
                if exported {
                    m.exported.insert(key.clone());
                }
                m.by_key.entry(key).or_default().push(index);
            }
        }
        for name in &m.methods {
            if !m.exported.contains(&format!("m:{name}")) && !is_builtin_method_name(name) {
                let renamed = format!("{}{name}", m.prefix);
                m.method_renames.insert(name.clone(), renamed);
            }
        }
        m.body = body;
        self.modules.push(m);
        let id = self.modules.len() - 1;
        for d in 0..self.modules[id].decls.len() {
            self.rewrite_declaration(t, id, d)?;
        }
        Ok(id)
    }

    /// `prefixFor`.
    fn prefix_for(&mut self, i: &Import) -> String {
        let plain = |s: &str| -> String {
            // UTF-16 units, as the regular expression counts.
            s.chars()
                .flat_map(|c| {
                    let keep = c.is_ascii_alphanumeric() || c == '_';
                    let c = if keep { c } else { '_' };
                    std::iter::repeat_n(c, if keep { 1 } else { c.len_utf16() })
                })
                .collect()
        };
        let mut base = format!("{}${}${}$", plain(&i.user), plain(&i.library), i.version);
        if base.starts_with(|c: char| c.is_ascii_digit()) {
            base.insert(0, '_');
        }
        let mut prefix = base.clone();
        let mut n = 2;
        while self.prefixes.contains(&prefix) {
            prefix = format!("{base}{n}$");
            n += 1;
        }
        self.prefixes.insert(prefix.clone());
        prefix
    }

    /// `rewriteDeclaration`, on the tree of the checks.
    fn rewrite_declaration(&mut self, t: &mut Tree, m: ModuleId, d: usize) -> Result<(), Fail> {
        let node = self.modules[m].decls[d].node;
        let mut refs = Vec::new();
        let mut seen = HashSet::new();
        let mut shadow = HashSet::new();
        match t[node].k {
            K::FunctionDeclaration => {
                let id = t[node].a.expect("a name");
                let module = &self.modules[m];
                let name = t[id].name.to_string();
                let renamed = match t[id].is_method {
                    true => module.method_renames.get(&name),
                    false => module.functions.get(&name),
                };
                if let Some(renamed) = renamed {
                    t[id].name = Rc::from(renamed.as_str());
                }
                shadow = hidden(t, node);
                let place = Place {
                    module: Some(m),
                    shadow: &shadow,
                };
                self.types(t, node, place, &mut refs);
                self.types(t, id, place, &mut refs);
                for p in t[node].list.clone() {
                    let default = t[p].k == K::AssignmentPattern;
                    let name = if default { t[p].a.expect("a name") } else { p };
                    self.types(t, name, place, &mut refs);
                    if default {
                        self.visit(t, t[p].b, place, &mut refs, &mut seen)?;
                    }
                }
                self.visit(t, t[node].b, place, &mut refs, &mut seen)?;
            }
            K::TypeDefinition => {
                let renamed = &self.modules[m].types[&*t[node].name];
                t[node].name = Rc::from(renamed.as_str());
                let place = Place {
                    module: Some(m),
                    shadow: &shadow,
                };
                self.visit(t, Some(node), place, &mut refs, &mut seen)?;
            }
            _ if t[node].is_enum => {
                let id = t[t[node].list[0]].a.expect("a name");
                let renamed = &self.modules[m].enums[&*t[id].name];
                t[id].name = Rc::from(renamed.as_str());
            }
            _ => {
                for x in t[node].list.clone() {
                    for id in named(t, t[x].a) {
                        if let Some(renamed) = self.modules[m].globals.get(&*t[id].name) {
                            t[id].name = Rc::from(renamed.as_str());
                        }
                    }
                }
                let place = Place {
                    module: Some(m),
                    shadow: &shadow,
                };
                for x in t[node].list.clone() {
                    self.visit(t, Some(x), place, &mut refs, &mut seen)?;
                }
            }
        }
        let decl = &mut self.modules[m].decls[d];
        decl.edges = refs;
        decl.shadow = shadow;
        Ok(())
    }

    /// `renameTypes`.
    fn types(&self, t: &mut Tree, id: Id, place: Place<'_>, refs: &mut Vec<Ref>) {
        if let Some(ty) = &t[id].var_type {
            let ty = self.type_string(ty, place, refs);
            t[id].var_type = Some(Rc::from(ty));
        }
        if let Some(ty) = &t[id].return_type {
            let ty = self.type_string(ty, place, refs);
            t[id].return_type = Some(Rc::from(ty));
        }
    }

    /// `renameTypeString`: every name in a type, `alias.Type` as one.
    fn type_string(&self, ty: &str, place: Place<'_>, refs: &mut Vec<Ref>) -> String {
        let letter = |c: char| c.is_ascii_alphabetic() || c == '_' || c == '$';
        let more = |c: char| letter(c) || c.is_ascii_digit();
        let word = |s: &str| s.find(|c| !more(c)).unwrap_or(s.len());
        let mut out = String::with_capacity(ty.len());
        let mut rest = ty;
        while let Some(start) = rest.find(letter) {
            out.push_str(&rest[..start]);
            rest = &rest[start..];
            let first = &rest[..word(rest)];
            rest = &rest[first.len()..];
            let member = rest
                .strip_prefix('.')
                .filter(|r| r.starts_with(letter))
                .map(|r| &r[..word(r)]);
            match member {
                Some(member) => {
                    rest = &rest[member.len() + 1..];
                    match self.alias_type(first, member, place, refs) {
                        Some(name) => out.push_str(&name),
                        None => {
                            out.push_str(first);
                            out.push('.');
                            out.push_str(member);
                        }
                    }
                }
                None => match self.own_type(first, place, refs) {
                    Some(name) => out.push_str(&name),
                    None => out.push_str(first),
                },
            }
        }
        out.push_str(rest);
        out
    }

    /// A type or an enum of the library itself.
    fn own_type(&self, name: &str, place: Place<'_>, refs: &mut Vec<Ref>) -> Option<String> {
        let m = place.module?;
        let module = &self.modules[m];
        let (key, renamed) = match module.types.get(name) {
            Some(renamed) => ("t", renamed),
            None => ("e", module.enums.get(name)?),
        };
        refs.push(Ref::Decl(m, format!("{key}:{name}")));
        Some(renamed.clone())
    }

    fn imports(&self, place: Place<'_>) -> &Imports {
        match place.module {
            Some(m) => &self.modules[m].imports,
            None => &self.imports,
        }
    }

    /// `aliasType`: `alias.Type`, `alias.Enum`.
    fn alias_type(
        &self,
        alias: &str,
        member: &str,
        place: Place<'_>,
        refs: &mut Vec<Ref>,
    ) -> Option<String> {
        let m = match self.imports(place).get(alias)? {
            Imported::Module(m) => *m,
            Imported::Missing(path) => {
                missing(path, format!("{alias}.{member}"), place, refs);
                return None;
            }
        };
        let module = &self.modules[m];
        for (kind, names) in [("t", &module.types), ("e", &module.enums)] {
            let key = format!("{kind}:{member}");
            if module.exported.contains(&key) {
                refs.push(Ref::Decl(m, key));
                return names.get(member).cloned();
            }
        }
        None
    }

    /// `linkAliasCall`: what `alias.name(…)` calls; `None`: nothing of a
    /// library (a function of the namespace the alias is named like).
    fn alias_call(
        &self,
        alias: &str,
        name: &str,
        place: Place<'_>,
        refs: &mut Vec<Ref>,
    ) -> Result<Option<Called>, Fail> {
        let m = match self.imports(place).get(alias) {
            None => return Ok(None),
            Some(Imported::Module(m)) => *m,
            Some(Imported::Missing(path)) => {
                missing(path, format!("{alias}.{name}()"), place, refs);
                return Ok(None);
            }
        };
        let module = &self.modules[m];
        for kind in ["f", "m"] {
            let key = format!("{kind}:{name}");
            if module.exported.contains(&key) {
                refs.push(Ref::Decl(m, key));
                return Ok(Some(match kind {
                    "f" => Called::Function(module.functions[name].clone()),
                    _ => Called::Method,
                }));
            }
        }
        if is_namespace(alias) {
            return Ok(None);
        }
        Err(Fail::Other(format!(
            "Could not find function or function reference \"{alias}.{name}\": library \"{}\" does not export it",
            module.path
        )))
    }

    /// `linkMethodCall`: the new name of the method `x.name()`, where it is
    /// one of the library's own.
    fn method_call(
        &self,
        object: Option<&str>,
        name: &str,
        place: Place<'_>,
        refs: &mut Vec<Ref>,
    ) -> Option<String> {
        if let Some(object) = object {
            if !place.shadow.contains(object)
                && (is_namespace(object) || self.imports(place).get(object).is_some())
            {
                return None;
            }
        }
        let key = format!("m:{name}");
        let mut renamed = None;
        if let Some(m) = place.module {
            let module = &self.modules[m];
            if module.methods.contains(name) {
                refs.push(Ref::Decl(m, key.clone()));
                renamed = module.method_renames.get(name).cloned();
            }
        }
        for (_, imported) in &self.imports(place).0 {
            if let Imported::Module(m) = imported {
                if self.modules[*m].exported.contains(&key) {
                    refs.push(Ref::Decl(*m, key.clone()));
                }
            }
        }
        renamed
    }

    /// `linkCallee`: the new name of `name` in `name(…)`.
    fn callee(&self, name: &str, place: Place<'_>, refs: &mut Vec<Ref>) -> Option<String> {
        let m = place.module?;
        let module = &self.modules[m];
        if let Some(renamed) = module.functions.get(name) {
            refs.push(Ref::Decl(m, format!("f:{name}")));
            return Some(renamed.clone());
        }
        if module.methods.contains(name) {
            refs.push(Ref::Decl(m, format!("m:{name}")));
            return module.method_renames.get(name).cloned();
        }
        if !place.shadow.contains(name) {
            if let Some(renamed) = module.types.get(name) {
                refs.push(Ref::Decl(m, format!("t:{name}")));
                return Some(renamed.clone());
            }
        }
        None
    }

    /// `visitReference`: the new name of a variable of the library.
    fn reference(&self, name: &str, place: Place<'_>, refs: &mut Vec<Ref>) -> Option<String> {
        let m = place.module.filter(|_| !place.shadow.contains(name))?;
        let renamed = self.modules[m].globals.get(name)?;
        refs.push(Ref::Decl(m, format!("g:{name}")));
        Some(renamed.clone())
    }

    /// A type or an enum of the library as the object of a member.
    fn object(&self, name: &str, place: Place<'_>, refs: &mut Vec<Ref>) -> Option<String> {
        let m = place.module.filter(|_| !place.shadow.contains(name))?;
        let module = &self.modules[m];
        let (ty, en) = (module.types.get(name), module.enums.get(name));
        if ty.is_some() {
            refs.push(Ref::Decl(m, format!("t:{name}")));
        }
        if en.is_some() {
            refs.push(Ref::Decl(m, format!("e:{name}")));
        }
        ty.or(en).cloned()
    }

    fn visit(
        &mut self,
        t: &mut Tree,
        id: Option<Id>,
        place: Place<'_>,
        refs: &mut Vec<Ref>,
        seen: &mut HashSet<Id>,
    ) -> Result<(), Fail> {
        let Some(id) = id.filter(|id| seen.insert(*id)) else {
            return Ok(());
        };
        self.types(t, id, place, refs);
        match t[id].k {
            K::CallExpression => return self.visit_call(t, id, place, refs, seen),
            K::MemberExpression => return self.visit_member(t, id, place, refs, seen),
            K::Identifier => {
                if let Some(name) = self.reference(&t[id].name, place, refs) {
                    t[id].name = Rc::from(name);
                }
                return Ok(());
            }
            K::Property => return self.visit(t, t[id].b, place, refs, seen),
            K::VariableDeclarator => {
                for name in named(t, t[id].a) {
                    self.types(t, name, place, refs);
                }
                return self.visit(t, t[id].b, place, refs, seen);
            }
            K::TypeDefinition => {
                for f in t[id].list.clone() {
                    self.types(t, f, place, refs);
                    self.visit(t, t[f].a, place, refs, seen)?;
                }
                return Ok(());
            }
            _ => {}
        }
        for (_, child) in t.all_children(id) {
            self.visit(t, Some(child), place, refs, seen)?;
        }
        Ok(())
    }

    fn visit_member(
        &mut self,
        t: &mut Tree,
        id: Id,
        place: Place<'_>,
        refs: &mut Vec<Ref>,
        seen: &mut HashSet<Id>,
    ) -> Result<(), Fail> {
        let (object, computed) = (t[id].a.expect("an object"), t[id].computed);
        if !computed {
            if t[object].k == K::MemberExpression {
                let names = t.member_names(object);
                if let Some((alias, member)) = names {
                    if let Some(name) = self.alias_type(alias, member, place, refs) {
                        // `lib.T.new(…).m()` begins there too.
                        self.placeless.insert(t[object].at);
                        become_name(t, object, &name);
                    }
                }
            } else if t[object].k == K::Identifier {
                if let Some(name) = self.object(&t[object].name, place, refs) {
                    t[object].name = Rc::from(name);
                }
            }
        }
        self.visit(t, Some(object), place, refs, seen)?;
        if computed {
            self.visit(t, t[id].b, place, refs, seen)?;
        }
        Ok(())
    }

    fn visit_call(
        &mut self,
        t: &mut Tree,
        id: Id,
        place: Place<'_>,
        refs: &mut Vec<Ref>,
        seen: &mut HashSet<Id>,
    ) -> Result<(), Fail> {
        let callee = t[id].a.expect("a callee");
        let c = &t[callee];
        if c.k == K::Identifier {
            if let Some(name) = self.callee(&c.name, place, refs) {
                t[callee].name = Rc::from(name);
            }
        } else if c.k == K::MemberExpression && !c.computed && t.ident_name(c.b).is_some() {
            let name = t.ident_name(c.b).expect("a name").to_string();
            let object = c.a.expect("an object");
            let alias = t.ident_name(Some(object)).map(str::to_string);
            let called = match &alias {
                Some(alias) => self.alias_call(alias, &name, place, refs)?,
                None => None,
            };
            match called {
                Some(called) => {
                    let at = t[id].at;
                    let made = self.link_call(t, id, callee, called, &name);
                    self.placeless.extend(made.map(|_| at));
                    let callee = t[id].a.expect("a callee");
                    if t[callee].k == K::MemberExpression {
                        self.visit(t, t[callee].a, place, refs, seen)?;
                    }
                }
                None => {
                    if let Some(renamed) = self.method_call(alias.as_deref(), &name, place, refs) {
                        let property = t[callee].b.expect("a property");
                        t[property].name = Rc::from(renamed);
                    }
                    self.visit(t, Some(callee), place, refs, seen)?;
                }
            }
        } else {
            self.visit(t, Some(callee), place, refs, seen)?;
        }
        for a in t[id].list.clone() {
            // `visit(ObjectExpression)`: its properties.
            self.visit(t, Some(a), place, refs, seen)?;
        }
        Ok(())
    }

    /// The call `alias.name(…)` as the linker writes it: `prefix$name(…)`,
    /// `x.name(…)` of a method with its receiver first, `name(…)` of one with
    /// named arguments alone. The name of a callee without a position: a
    /// function's has the alias's.
    fn link_call(
        &mut self,
        t: &mut Tree,
        id: Id,
        callee: Id,
        called: Called,
        name: &str,
    ) -> Option<String> {
        match called {
            Called::Function(renamed) => {
                let c = &t[callee];
                let (object, dot) = (c.a.expect("an object"), c.dot);
                let written = format!("{}.{name}", t[object].name);
                let pos = t[object].pos;
                become_name(t, callee, &renamed);
                t[callee].pos = pos;
                let call = &mut t[id];
                call.imported_call = true;
                call.dot = dot;
                call.written = Some(Rc::from(written));
                None
            }
            Called::Method => {
                let receiver = t[id].list.first().copied();
                match receiver.filter(|r| t[*r].k != K::ObjectExpression) {
                    Some(receiver) => {
                        t[id].list.remove(0);
                        let at = t[receiver].at;
                        t[callee].a = Some(receiver);
                        t[callee].at = at;
                        t[callee].dot = None;
                        t[id].at = at;
                        None
                    }
                    None => {
                        become_name(t, callee, name);
                        Some(name.to_string())
                    }
                }
            }
        }
    }

    /// `reach`: the declarations the references lead to.
    fn reach(&self, mut work: Vec<Ref>) -> Result<HashSet<(ModuleId, usize)>, Fail> {
        let mut out = HashSet::new();
        while let Some(r) = work.pop() {
            let (m, key) = match r {
                Ref::Decl(m, key) => (m, key),
                Ref::Missing { path, via, from } => {
                    return Err(Fail::Other(format!(
                        "Library \"{}\" uses {via} from \"{path}\", which could not be resolved",
                        self.modules[from].path
                    )))
                }
            };
            let module = &self.modules[m];
            for d in module.by_key.get(&key).into_iter().flatten() {
                if out.insert((m, *d)) {
                    work.extend(module.decls[*d].edges.iter().cloned());
                }
            }
        }
        Ok(out)
    }

    /// `emit`: a library behind the ones it imports, its declarations in their
    /// order.
    fn emitted(&self, reached: &HashSet<(ModuleId, usize)>) -> Vec<(ModuleId, usize)> {
        fn add(l: &Linker<'_>, imports: &Imports, order: &mut Vec<ModuleId>, seen: &mut Vec<bool>) {
            for (_, imported) in &imports.0 {
                if let Imported::Module(m) = imported {
                    if !std::mem::replace(&mut seen[*m], true) {
                        add(l, &l.modules[*m].imports, order, seen);
                        order.push(*m);
                    }
                }
            }
        }
        let mut order = Vec::new();
        let mut seen = vec![false; self.modules.len()];
        add(self, &self.imports, &mut order, &mut seen);
        order
            .into_iter()
            .flat_map(|m| (0..self.modules[m].decls.len()).map(move |d| (m, d)))
            .filter(|d| reached.contains(d))
            .collect()
    }

    /// A declaration of a library as it stands in the script.
    fn declaration(&self, m: ModuleId, d: usize) -> Result<Stmt, Fail> {
        let module = &self.modules[m];
        let decl = &module.decls[d];
        let mut s = module.body[decl.stmt].clone();
        let rewrite = Rewrite {
            linker: self,
            place: Place {
                module: Some(m),
                shadow: &decl.shadow,
            },
        };
        let spelled = |name: &mut ast::Name, names: &HashMap<String, String>| {
            if let Some(renamed) = names.get(&name.pinets_name()) {
                let plain = match name.pinets_var {
                    true => renamed.strip_suffix("_var").unwrap_or(renamed),
                    false => renamed,
                };
                name.text = plain.to_string();
            }
        };
        match &mut s.kind {
            StmtKind::Function(f) => {
                let names = match f.method {
                    true => &module.method_renames,
                    false => &module.functions,
                };
                spelled(&mut f.name, names);
                rewrite.function(f);
            }
            StmtKind::Type(d) => {
                spelled(&mut d.name, &module.types);
                rewrite.fields(&mut d.fields);
            }
            StmtKind::Enum(d) => spelled(&mut d.name, &module.enums),
            _ => {
                // A variable declared inside the value with the name of one of
                // the library's: its uses would mean the other.
                let inner = inner_names(&s);
                if inner.iter().any(|n| module.globals.contains_key(n)) {
                    return Err(Fail::Unsupported(
                        "a library's variable whose value declares a name of the library".into(),
                        s.start,
                    ));
                }
                match &mut s.kind {
                    StmtKind::VarDecl(d) => {
                        for x in &mut d.declarators {
                            spelled(&mut x.name, &module.globals);
                        }
                    }
                    StmtKind::Tuple(d) => {
                        for name in &mut d.names {
                            spelled(name, &module.globals);
                        }
                    }
                    _ => {}
                }
                rewrite.stmt(&mut s);
            }
        }
        Ok(s)
    }
}

/// What `alias.name(…)` calls.
enum Called {
    /// The function by its new name.
    Function(String),
    Method,
}

/// The names the statements inside a declaration's value declare.
fn inner_names(s: &Stmt) -> HashSet<String> {
    let mut out: Vec<String> = Vec::new();
    let mut top = true;
    crate::walk::statements(std::slice::from_ref(s), &mut |s| {
        if !std::mem::replace(&mut top, false) {
            out.extend(declared(s));
            out.extend(match &s.kind {
                StmtKind::ForRange(f) => vec![f.var.pinets_name()],
                StmtKind::ForIn(f) => targets(&f.target),
                _ => Vec::new(),
            });
        }
    });
    crate::walk::expressions(std::slice::from_ref(s), &mut |e| match &e.kind {
        ExprKind::ForRange(f) => out.push(f.var.pinets_name()),
        ExprKind::ForIn(f) => out.extend(targets(&f.target)),
        _ => {}
    });
    out.into_iter().collect()
}

fn targets(t: &ast::ForTarget) -> Vec<String> {
    match t {
        ast::ForTarget::Name(n) => vec![n.pinets_name()],
        ast::ForTarget::Tuple(names) => names.iter().map(ast::Name::pinets_name).collect(),
    }
}

fn missing(path: &str, via: String, place: Place<'_>, refs: &mut Vec<Ref>) {
    if let Some(from) = place.module {
        refs.push(Ref::Missing {
            path: path.to_string(),
            via,
            from,
        });
    }
}

/// `UC`: the statements of a body, sequences laid out, with their nodes. (A
/// top-level `once` is a sequence too, of nothing anything can name.)
fn flatten(t: &Tree, body: &[Stmt], nodes: &[Id], out: &mut Vec<Stmt>, ids: &mut Vec<Id>) {
    for (s, id) in body.iter().zip(nodes) {
        match &s.kind {
            StmtKind::Sequence(list) => flatten(t, list, &t[*id].list, out, ids),
            _ => {
                out.push(s.clone());
                ids.push(*id);
            }
        }
    }
}

/// The names a variable declaration declares, as PineTS spells them.
fn declared(s: &Stmt) -> Vec<String> {
    match &s.kind {
        StmtKind::VarDecl(d) => d.declarators.iter().map(|d| d.name.pinets_name()).collect(),
        StmtKind::Tuple(d) => d.names.iter().map(ast::Name::pinets_name).collect(),
        _ => Vec::new(),
    }
}

/// `J0`: the names of a declarator.
fn named(t: &Tree, id: Option<Id>) -> Vec<Id> {
    let Some(id) = id else { return Vec::new() };
    match t[id].k {
        K::Identifier => vec![id],
        K::ArrayPattern => t[id].list.clone(),
        _ => Vec::new(),
    }
}

/// `fte`: the parameters and variables of a function.
fn hidden(t: &Tree, function: Id) -> HashSet<Rc<str>> {
    let mut out = HashSet::new();
    for p in &t[function].list {
        let name = match t[*p].k {
            K::AssignmentPattern => t[*p].a,
            _ => Some(*p),
        };
        out.extend(name.map(|n| t[n].name.clone()));
    }
    let mut seen = HashSet::new();
    let mut work: Vec<Id> = t[function].b.into_iter().collect();
    while let Some(id) = work.pop() {
        if !seen.insert(id) {
            continue;
        }
        if t[id].k == K::VariableDeclarator {
            out.extend(named(t, t[id].a).into_iter().map(|n| t[n].name.clone()));
        }
        work.extend(t.all_children(id).into_iter().map(|(_, c)| c));
    }
    out
}

/// `mte`: a node becomes a name without a position.
fn become_name(t: &mut Tree, id: Id, name: &str) {
    let at = t[id].at;
    let mut n = super::tree::Node::new(K::Identifier);
    n.name = Rc::from(name);
    n.at = at;
    t[id] = n;
}

/// The same walk over the syntax tree the lowering reads.
struct Rewrite<'l, 's> {
    linker: &'l Linker<'s>,
    place: Place<'l>,
}

impl Rewrite<'_, '_> {
    fn ty(&self, ty: &mut Option<String>) {
        if let Some(ty) = ty {
            *ty = self.linker.type_string(ty, self.place, &mut Vec::new());
        }
    }

    fn function(&self, f: &mut ast::FunctionDecl) {
        self.ty(&mut f.return_type);
        for p in &mut f.params {
            self.ty(&mut p.ty);
            if let Some(d) = &mut p.default {
                self.expr(d);
            }
        }
        self.stmts(&mut f.body);
    }

    fn fields(&self, fields: &mut [ast::Field]) {
        for f in fields {
            self.ty(&mut f.ty);
            if let Some(d) = &mut f.default {
                self.expr(d);
            }
        }
    }

    fn stmts(&self, list: &mut [Stmt]) {
        for s in list {
            self.stmt(s);
        }
    }

    fn stmt(&self, s: &mut Stmt) {
        match &mut s.kind {
            StmtKind::Expr(e) => self.expr(e),
            StmtKind::Assign(a) => {
                self.expr(&mut a.target);
                self.expr(&mut a.value);
            }
            StmtKind::VarDecl(d) => {
                for x in &mut d.declarators {
                    self.ty(&mut x.ty);
                    self.expr(&mut x.init);
                }
            }
            StmtKind::Tuple(d) => self.expr(&mut d.init),
            StmtKind::Function(f) => self.function(f),
            StmtKind::Type(d) => self.fields(&mut d.fields),
            StmtKind::Enum(_) | StmtKind::Import(_) | StmtKind::Break | StmtKind::Continue => {}
            StmtKind::If(i) => self.if_stmt(i),
            StmtKind::ForRange(f) => self.for_range(f),
            StmtKind::ForIn(f) => self.for_in(f),
            StmtKind::While(w) => self.while_loop(w),
            StmtKind::Once(o) => {
                if let Some(test) = &mut o.test {
                    self.expr(test);
                }
                self.stmts(&mut o.body);
            }
            StmtKind::Sequence(list) => self.stmts(list),
        }
    }

    fn if_stmt(&self, i: &mut ast::IfStmt) {
        self.expr(&mut i.test);
        self.stmts(&mut i.then);
        match i.otherwise.as_deref_mut() {
            Some(Else::If(inner)) => self.if_stmt(inner),
            Some(Else::Block(b)) => self.stmts(b),
            None => {}
        }
    }

    fn for_range(&self, f: &mut ast::ForRange) {
        self.expr(&mut f.from);
        self.expr(&mut f.to);
        if let Some(step) = &mut f.step {
            self.expr(step);
        }
        self.stmts(&mut f.body);
    }

    fn for_in(&self, f: &mut ast::ForIn) {
        self.expr(&mut f.iterable);
        self.stmts(&mut f.body);
    }

    fn while_loop(&self, w: &mut ast::While) {
        self.expr(&mut w.test);
        self.stmts(&mut w.body);
    }

    fn expr(&self, e: &mut Expr) {
        let refs = &mut Vec::new();
        match &mut e.kind {
            ExprKind::Number { .. }
            | ExprKind::String { .. }
            | ExprKind::Bool(_)
            | ExprKind::Color { .. } => {}
            ExprKind::Ident { .. } => {
                let name = e.pinets_ident().expect("a name");
                if let Some(renamed) = self.linker.reference(&name, self.place, refs) {
                    rename(e, &renamed);
                }
            }
            ExprKind::Unary { operand, .. } => self.expr(operand),
            ExprKind::Binary { left, right, .. } => {
                self.expr(left);
                self.expr(right);
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                self.expr(test);
                self.expr(then);
                self.expr(otherwise);
            }
            ExprKind::Member { object, .. } => self.object(object),
            ExprKind::Index { object, index } => {
                self.expr(object);
                self.expr(index);
            }
            ExprKind::Call { .. } => self.call(e),
            ExprKind::Generic { target, generic } => {
                self.expr(target);
                self.generic(generic);
            }
            ExprKind::Tuple(list) => {
                for x in list {
                    self.expr(x);
                }
            }
            ExprKind::If(i) => {
                self.expr(&mut i.test);
                self.stmts(&mut i.then);
                match &mut i.otherwise {
                    Some(ElseExpr::If(inner)) => self.expr(inner),
                    Some(ElseExpr::Block(b)) => self.stmts(b),
                    None => {}
                }
            }
            ExprKind::Switch(sw) => {
                if let Some(d) = &mut sw.discriminant {
                    self.expr(d);
                }
                for c in &mut sw.cases {
                    if let Some(test) = &mut c.test {
                        self.expr(test);
                    }
                    self.stmts(&mut c.body);
                }
            }
            ExprKind::ForRange(f) => self.for_range(f),
            ExprKind::ForIn(f) => self.for_in(f),
            ExprKind::While(w) => self.while_loop(w),
        }
    }

    /// The object of a member that is not computed (`visitMember`).
    fn object(&self, object: &mut Expr) {
        let refs = &mut Vec::new();
        let node = object.pinets_node();
        let renamed = match &node.kind {
            ExprKind::Member {
                object: alias,
                property,
                ..
            } => alias
                .pinets_ident()
                .and_then(|alias| self.linker.alias_type(&alias, property, self.place, refs)),
            ExprKind::Ident { .. } => {
                let name = node.pinets_ident().expect("a name");
                self.linker.object(&name, self.place, refs)
            }
            _ => None,
        };
        match renamed {
            Some(renamed) => rename(object, &renamed),
            None => self.expr(object),
        }
    }

    fn call(&self, e: &mut Expr) {
        let refs = &mut Vec::new();
        let ExprKind::Call {
            callee,
            generic,
            args,
        } = &mut e.kind
        else {
            unreachable!("a call");
        };
        if let Some(generic) = generic {
            self.generic(generic);
        }
        let mut at = None;
        let node = callee.pinets_node();
        match &node.kind {
            ExprKind::Ident { .. } => {
                let name = node.pinets_ident().expect("a name");
                if let Some(renamed) = self.linker.callee(&name, self.place, refs) {
                    rename(callee, &renamed);
                }
            }
            ExprKind::Member {
                object,
                property,
                dot,
            } => {
                let dot = *dot;
                let (alias, name) = (object.pinets_ident(), property.clone());
                let called = alias.as_ref().and_then(|alias| {
                    let called = self.linker.alias_call(alias, &name, self.place, refs);
                    called.expect("linked before")
                });
                match called {
                    Some(Called::Function(renamed)) => rename(callee, &renamed),
                    Some(Called::Method) => {
                        if args.first().is_some_and(|a| a.name.is_none()) {
                            let mut receiver = args.remove(0).value;
                            self.expr(&mut receiver);
                            at = Some(receiver.pos);
                            **callee = Expr {
                                pos: receiver.pos,
                                kind: ExprKind::Member {
                                    object: Box::new(receiver),
                                    property: name,
                                    dot,
                                },
                                group_start: None,
                            };
                        } else {
                            rename(callee, &name);
                        }
                    }
                    None => {
                        let object = alias.as_deref();
                        let renamed = self.linker.method_call(object, &name, self.place, refs);
                        if let ExprKind::Member {
                            object, property, ..
                        } = &mut callee.pinets_node_mut().kind
                        {
                            if let Some(renamed) = renamed {
                                *property = renamed;
                            }
                            self.object(object);
                        }
                    }
                }
            }
            _ => self.expr(callee),
        }
        for a in args {
            self.expr(&mut a.value);
        }
        if let Some(at) = at {
            e.pos = at;
        }
    }

    /// The types of a constructor (`array.new<lib.T>`), which the JavaScript
    /// engine drops; the lowering goes by them.
    fn generic(&self, generic: &mut ast::GenericArgs) {
        let refs = &mut Vec::new();
        let mut out: Vec<GenericToken> = Vec::with_capacity(generic.tokens.len());
        let tokens = &generic.tokens;
        let mut i = 0;
        while i < tokens.len() {
            if let GenericToken::Name(name) = &tokens[i] {
                if let (Some(GenericToken::Dot), Some(GenericToken::Name(member))) =
                    (tokens.get(i + 1), tokens.get(i + 2))
                {
                    if let Some(renamed) = self.linker.alias_type(name, member, self.place, refs) {
                        out.push(GenericToken::Name(renamed));
                    } else {
                        out.extend(tokens[i..i + 3].iter().cloned());
                    }
                    i += 3;
                    continue;
                }
                if let Some(renamed) = self.linker.own_type(name, self.place, refs) {
                    out.push(GenericToken::Name(renamed));
                    i += 1;
                    continue;
                }
            }
            out.push(tokens[i].clone());
            i += 1;
        }
        generic.tokens = out;
    }
}

/// The expression becomes a name, where it stood.
fn rename(e: &mut Expr, name: &str) {
    let e = e.pinets_node_mut();
    let marked = matches!(
        e.kind,
        ExprKind::Ident {
            pinets_var: true,
            ..
        }
    );
    let plain = name.strip_suffix("_var").filter(|_| marked);
    e.kind = ExprKind::Ident {
        name: plain.unwrap_or(name).to_string(),
        pinets_var: plain.is_some(),
    };
}
