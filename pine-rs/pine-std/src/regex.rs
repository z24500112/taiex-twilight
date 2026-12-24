// SPDX-License-Identifier: AGPL-3.0-only

//! `str.match()` (M4): the first match of a JavaScript regular expression
//! without flags (`new RegExp(regex)`, ECMA-262 §22.2 with annex B), by UTF-16
//! units and with backtracking. A pattern JavaScript refuses, a look behind, a
//! reference by name or a search without end is `None`: not supported.

type Code = u16;

#[derive(Debug, Clone)]
enum Node {
    Unit(Code),
    /// Every unit but the ends of lines.
    Any,
    Set(Vec<(Code, Code)>, bool),
    Start,
    End,
    Boundary(bool),
    /// A group and its number, 0 for one that does not capture.
    Group(usize, Box<Node>),
    Ahead(Box<Node>, bool),
    Back(usize),
    Seq(Vec<Node>),
    Either(Vec<Node>),
    Repeat {
        node: Box<Node>,
        least: usize,
        most: Option<usize>,
        greedy: bool,
        /// The groups within: undefined again on every turn.
        groups: (usize, usize),
    },
}

const DIGITS: &[(Code, Code)] = &[(48, 57)];
const WORD: &[(Code, Code)] = &[(48, 57), (65, 90), (95, 95), (97, 122)];
const SPACE: &[(Code, Code)] = &[
    (9, 13),
    (32, 32),
    (0xa0, 0xa0),
    (0x1680, 0x1680),
    (0x2000, 0x200a),
    (0x2028, 0x2029),
    (0x202f, 0x202f),
    (0x205f, 0x205f),
    (0x3000, 0x3000),
    (0xfeff, 0xfeff),
];

fn within(set: &[(Code, Code)], c: Code) -> bool {
    set.iter().any(|(a, b)| (*a..=*b).contains(&c))
}

/// The units that are not in a set.
fn others(set: &[(Code, Code)]) -> Vec<(Code, Code)> {
    let (mut from, mut out) = (0u32, Vec::new());
    for (a, b) in set {
        if u32::from(*a) > from {
            out.push((from as Code, a - 1));
        }
        from = u32::from(*b) + 1;
    }
    if from <= 0xffff {
        out.push((from as Code, 0xffff));
    }
    out
}

struct Parser<'a> {
    text: &'a [Code],
    at: usize,
    /// The groups opened so far, and those of the whole pattern.
    opened: usize,
    groups: usize,
    names: Vec<&'a [Code]>,
    depth: usize,
}

const fn unit(c: char) -> Code {
    c as Code
}

fn digit(c: Code) -> Option<usize> {
    (48..58).contains(&c).then(|| usize::from(c) - 48)
}

fn hex(units: &[Code], n: usize) -> Option<Code> {
    let digits: String = units
        .get(..n)?
        .iter()
        .map(|c| char::from_u32(u32::from(*c)).unwrap_or(' '))
        .collect();
    let plain = digits.bytes().all(|b| b.is_ascii_hexdigit());
    plain.then(|| Code::from_str_radix(&digits, 16).ok())?
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<Code> {
        self.text.get(self.at).copied()
    }

    fn eat(&mut self, c: char) -> bool {
        let is = self.peek() == Some(unit(c));
        self.at += usize::from(is);
        is
    }

    fn starts(&self, s: &str) -> bool {
        let mut units = self.text[self.at..].iter();
        s.encode_utf16().all(|c| units.next() == Some(&c))
    }

    fn either(&mut self) -> Option<Node> {
        self.depth += 1;
        if self.depth > 100 {
            return None;
        }
        let mut ways = vec![self.sequence()?];
        while self.eat('|') {
            ways.push(self.sequence()?);
        }
        self.depth -= 1;
        Some(match ways.len() {
            1 => ways.remove(0),
            _ => Node::Either(ways),
        })
    }

    fn sequence(&mut self) -> Option<Node> {
        let mut parts = Vec::new();
        while let Some(c) = self.peek() {
            if c == unit('|') || c == unit(')') {
                break;
            }
            let first = self.opened;
            let node = self.atom()?;
            let repeats = !matches!(node, Node::Start | Node::End | Node::Boundary(_));
            let node = match self.quantifier()? {
                None => node,
                Some(_) if !repeats => return None,
                Some((least, most, greedy)) => Node::Repeat {
                    node: Box::new(node),
                    least,
                    most,
                    greedy,
                    groups: (first + 1, self.opened + 1),
                },
            };
            parts.push(node);
        }
        Some(Node::Seq(parts))
    }

    /// `{n}`, `{n,}`, `{n,m}`: its bounds and its length.
    fn braces(&self) -> Option<(usize, Option<usize>, usize)> {
        let mut at = self.at + 1;
        let number = |at: &mut usize| {
            let from = *at;
            let mut n = 0usize;
            while let Some(d) = self.text.get(*at).and_then(|c| digit(*c)) {
                n = n.saturating_mul(10).saturating_add(d);
                *at += 1;
            }
            (*at > from).then_some(n)
        };
        let least = number(&mut at)?;
        let mut most = Some(least);
        if self.text.get(at) == Some(&unit(',')) {
            at += 1;
            most = number(&mut at);
        }
        (self.text.get(at) == Some(&unit('}'))).then_some((least, most, at + 1 - self.at))
    }

    /// A quantifier where one is: `None` for a pattern that is refused.
    #[allow(clippy::type_complexity)]
    fn quantifier(&mut self) -> Option<Option<(usize, Option<usize>, bool)>> {
        let (least, most, len) = match self.peek().map(|c| char::from_u32(u32::from(c))) {
            Some(Some('*')) => (0, None, 1),
            Some(Some('+')) => (1, None, 1),
            Some(Some('?')) => (0, Some(1), 1),
            Some(Some('{')) => match self.braces() {
                Some(bounds) => bounds,
                None => return Some(None),
            },
            _ => return Some(None),
        };
        self.at += len;
        if most.is_some_and(|m| m < least) {
            return None;
        }
        let greedy = !self.eat('?');
        Some(Some((least, most, greedy)))
    }

    fn atom(&mut self) -> Option<Node> {
        let c = self.peek()?;
        let known = char::from_u32(u32::from(c)).unwrap_or(' ');
        match known {
            '^' | '$' | '.' => {
                self.at += 1;
                Some(match known {
                    '^' => Node::Start,
                    '$' => Node::End,
                    _ => Node::Any,
                })
            }
            '(' => self.group(),
            '[' => self.class(),
            '\\' => {
                self.at += 1;
                self.escape()
            }
            '*' | '+' | '?' => None,
            '{' if self.braces().is_some() => None,
            _ => {
                self.at += 1;
                Some(Node::Unit(c))
            }
        }
    }

    fn group(&mut self) -> Option<Node> {
        let mut number = 0;
        let mut ahead = None;
        if self.starts("(?:") {
            self.at += 3;
        } else if self.starts("(?=") || self.starts("(?!") {
            ahead = Some(self.starts("(?="));
            self.at += 3;
        } else {
            if self.starts("(?<=") || self.starts("(?<!") {
                return None;
            }
            if self.starts("(?<") {
                // A name: letters alone are taken.
                self.at += 3;
                let from = self.at;
                while self.peek().is_some_and(|c| within(WORD, c)) {
                    self.at += 1;
                }
                let first = *self.text.get(from)?;
                if self.at == from || within(DIGITS, first) || !self.eat('>') {
                    return None;
                }
                // Two groups of a name are refused unless in other branches.
                let name: &'a [Code] = &self.text[from..self.at - 1];
                if self.names.contains(&name) {
                    return None;
                }
                self.names.push(name);
            } else if self.starts("(?") {
                return None;
            } else {
                self.at += 1;
            }
            self.opened += 1;
            number = self.opened;
        }
        let inner = Box::new(self.either()?);
        if !self.eat(')') {
            return None;
        }
        Some(match ahead {
            Some(found) => Node::Ahead(inner, found),
            None => Node::Group(number, inner),
        })
    }

    /// A class of units by a letter (`\d`).
    fn letter_class(c: Code) -> Option<Vec<(Code, Code)>> {
        Some(match char::from_u32(u32::from(c))? {
            'd' => DIGITS.to_vec(),
            'D' => others(DIGITS),
            'w' => WORD.to_vec(),
            'W' => others(WORD),
            's' => SPACE.to_vec(),
            'S' => others(SPACE),
            _ => return None,
        })
    }

    /// What follows a backslash outside a class.
    fn escape(&mut self) -> Option<Node> {
        let c = self.peek()?;
        if let Some(set) = Self::letter_class(c) {
            self.at += 1;
            return Some(Node::Set(set, false));
        }
        if c == unit('b') || c == unit('B') {
            self.at += 1;
            return Some(Node::Boundary(c == unit('b')));
        }
        if c == unit('k') {
            // By name where the pattern has names: refused; else a `k`.
            let named = self
                .text
                .windows(3)
                .any(|w| w[0] == unit('(') && w[1] == unit('?') && w[2] == unit('<'));
            if named {
                return None;
            }
        }
        if (49..58).contains(&c) {
            // `\12` is a group where there are as many, else octal.
            let (mut n, mut at) = (0usize, self.at);
            while let Some(d) = self.text.get(at).and_then(|c| digit(*c)) {
                n = n.saturating_mul(10).saturating_add(d);
                at += 1;
            }
            if n <= self.groups {
                self.at = at;
                return Some(Node::Back(n));
            }
        }
        self.unit_escape(false).map(Node::Unit)
    }

    /// An escape that is one unit.
    fn unit_escape(&mut self, class: bool) -> Option<Code> {
        let c = self.peek()?;
        self.at += 1;
        let rest = &self.text[self.at..];
        Some(match char::from_u32(u32::from(c)).unwrap_or(' ') {
            't' => 9,
            'n' => 10,
            'v' => 11,
            'f' => 12,
            'r' => 13,
            'b' if class => 8,
            'c' => {
                let next = rest.first().copied().unwrap_or(0);
                let letter = char::from_u32(u32::from(next)).unwrap_or(' ');
                if letter.is_ascii_alphabetic()
                    || class && (letter.is_ascii_digit() || letter == '_')
                {
                    self.at += 1;
                    next % 32
                } else {
                    // The backslash is itself, the `c` comes next.
                    self.at -= 1;
                    unit('\\')
                }
            }
            'x' => match hex(rest, 2) {
                Some(n) => {
                    self.at += 2;
                    n
                }
                None => c,
            },
            'u' => match hex(rest, 4) {
                Some(n) => {
                    self.at += 4;
                    n
                }
                None => c,
            },
            '0'..='7' => {
                let mut n = c - 48;
                for _ in 0..2 {
                    match self.peek() {
                        Some(d @ 48..=55) if n * 8 + (d - 48) <= 255 => {
                            n = n * 8 + (d - 48);
                            self.at += 1;
                        }
                        _ => break,
                    }
                }
                n
            }
            _ => c,
        })
    }

    fn class(&mut self) -> Option<Node> {
        self.at += 1;
        let not = self.eat('^');
        let mut set = Vec::new();
        /// A unit, or a class of units (`\d`).
        enum Item {
            Unit(Code),
            Set(Vec<(Code, Code)>),
        }
        let item = |p: &mut Self| -> Option<Item> {
            let c = p.peek()?;
            p.at += 1;
            if c != unit('\\') {
                return Some(Item::Unit(c));
            }
            if let Some(set) = Self::letter_class(p.peek()?) {
                p.at += 1;
                return Some(Item::Set(set));
            }
            p.unit_escape(true).map(Item::Unit)
        };
        loop {
            if self.eat(']') {
                return Some(Node::Set(set, not));
            }
            let first = item(self)?;
            let range = self.peek() == Some(unit('-'))
                && self.text.get(self.at + 1).is_some_and(|c| *c != unit(']'));
            if !range {
                match first {
                    Item::Unit(c) => set.push((c, c)),
                    Item::Set(s) => set.extend(s),
                }
                continue;
            }
            self.at += 1;
            match (first, item(self)?) {
                (Item::Unit(a), Item::Unit(b)) if a <= b => set.push((a, b)),
                (Item::Unit(_), Item::Unit(_)) => return None,
                // With a class of units the dash is one of its own.
                (a, b) => {
                    set.push((unit('-'), unit('-')));
                    for item in [a, b] {
                        match item {
                            Item::Unit(c) => set.push((c, c)),
                            Item::Set(s) => set.extend(s),
                        }
                    }
                }
            }
        }
    }
}

#[derive(Debug)]
enum Step {
    Unit(Code),
    Any,
    Set(Vec<(Code, Code)>, bool),
    Start,
    End,
    Boundary(bool),
    Back(usize),
    /// A place to keep: a group's start or end, a turn's start.
    Keep(usize),
    /// The groups of a turn undefined again.
    Forget(usize, usize),
    /// Fails where the turn since the kept place took nothing.
    Moved(usize),
    /// Two ways, the first before the second.
    Either(usize, usize),
    Go(usize),
    /// A look ahead: its steps are from the next one up to the other.
    Ahead(bool, usize),
    Done,
}

struct Program {
    steps: Vec<Step>,
    /// Places kept: two for every group, then one for every loop.
    places: usize,
}

/// The most steps a pattern may have, and a search may take.
const LONGEST: usize = 20_000;
const SEARCH: usize = 5_000_000;

impl Program {
    fn add(&mut self, node: &Node) -> Option<()> {
        if self.steps.len() > LONGEST {
            return None;
        }
        match node {
            Node::Unit(c) => self.steps.push(Step::Unit(*c)),
            Node::Any => self.steps.push(Step::Any),
            Node::Set(set, not) => self.steps.push(Step::Set(set.clone(), *not)),
            Node::Start => self.steps.push(Step::Start),
            Node::End => self.steps.push(Step::End),
            Node::Boundary(is) => self.steps.push(Step::Boundary(*is)),
            Node::Back(n) => self.steps.push(Step::Back(*n)),
            Node::Group(0, node) => self.add(node)?,
            Node::Group(n, node) => {
                self.steps.push(Step::Keep(2 * n));
                self.add(node)?;
                self.steps.push(Step::Keep(2 * n + 1));
            }
            Node::Ahead(node, found) => {
                let at = self.steps.len();
                self.steps.push(Step::Done);
                self.add(node)?;
                self.steps.push(Step::Done);
                self.steps[at] = Step::Ahead(*found, self.steps.len());
            }
            Node::Seq(parts) => {
                for part in parts {
                    self.add(part)?;
                }
            }
            Node::Either(ways) => {
                let mut ends = Vec::new();
                for (i, way) in ways.iter().enumerate() {
                    if i + 1 == ways.len() {
                        self.add(way)?;
                        break;
                    }
                    let at = self.steps.len();
                    self.steps.push(Step::Done);
                    self.add(way)?;
                    ends.push(self.steps.len());
                    self.steps.push(Step::Done);
                    self.steps[at] = Step::Either(at + 1, self.steps.len());
                }
                for end in ends {
                    self.steps[end] = Step::Go(self.steps.len());
                }
            }
            Node::Repeat {
                node,
                least,
                most,
                greedy,
                groups,
            } => {
                let turn = |p: &mut Program| {
                    if groups.0 < groups.1 {
                        p.steps.push(Step::Forget(2 * groups.0, 2 * groups.1));
                    }
                    p.add(node)
                };
                for _ in 0..*least {
                    turn(self)?;
                }
                let place = self.places;
                self.places += 1;
                let either = |inside: usize, after: usize| match greedy {
                    true => Step::Either(inside, after),
                    false => Step::Either(after, inside),
                };
                let optional = most.map_or(1, |m| m - least);
                let mut starts = Vec::new();
                for _ in 0..optional {
                    starts.push(self.steps.len());
                    self.steps.push(Step::Done);
                    self.steps.push(Step::Keep(place));
                    turn(self)?;
                    self.steps.push(Step::Moved(place));
                }
                if most.is_none() {
                    self.steps.push(Step::Go(starts[0]));
                }
                for start in starts {
                    self.steps[start] = either(start + 1, self.steps.len());
                }
            }
        }
        Some(())
    }

    /// Where a match from `at` on ends, by the steps from `from` on; `Err`
    /// where the search takes too long.
    fn run(
        &self,
        from: usize,
        at: usize,
        text: &[Code],
        places: &mut Vec<Option<usize>>,
        budget: &mut usize,
    ) -> Result<Option<usize>, ()> {
        let word = |i: Option<usize>| {
            let c = i.and_then(|i| text.get(i));
            c.is_some_and(|c| within(WORD, *c))
        };
        let mut other: Vec<(usize, usize, Vec<Option<usize>>)> = Vec::new();
        let (mut step, mut at) = (from, at);
        loop {
            *budget = budget.checked_sub(1).ok_or(())?;
            let next = text.get(at).copied();
            let goes = match &self.steps[step] {
                Step::Done => return Ok(Some(at)),
                Step::Unit(c) => {
                    at += 1;
                    next == Some(*c)
                }
                Step::Any => {
                    at += 1;
                    next.is_some_and(|c| !matches!(c, 10 | 13 | 0x2028 | 0x2029))
                }
                Step::Set(set, not) => {
                    at += 1;
                    next.is_some_and(|c| within(set, c) != *not)
                }
                Step::Start => at == 0,
                Step::End => at == text.len(),
                Step::Boundary(is) => (word(at.checked_sub(1)) != word(Some(at))) == *is,
                Step::Back(n) => match (places[2 * n], places[2 * n + 1]) {
                    (Some(a), Some(b)) => {
                        let same = text[at..].starts_with(&text[a..b]);
                        at += b - a;
                        same
                    }
                    _ => true,
                },
                Step::Keep(place) => {
                    places[*place] = Some(at);
                    true
                }
                Step::Forget(a, b) => {
                    places[*a..*b].fill(None);
                    true
                }
                Step::Moved(place) => places[*place] != Some(at),
                Step::Either(first, second) => {
                    if other.len() > LONGEST {
                        return Err(());
                    }
                    other.push((*second, at, places.clone()));
                    step = *first;
                    continue;
                }
                Step::Go(to) => {
                    step = *to;
                    continue;
                }
                Step::Ahead(found, after) => {
                    let mut inner = places.clone();
                    let is = self.run(step + 1, at, text, &mut inner, budget)?.is_some();
                    if is && *found {
                        *places = inner;
                    }
                    if is == *found {
                        step = *after;
                        continue;
                    }
                    false
                }
            };
            if goes {
                step += 1;
                continue;
            }
            match other.pop() {
                None => return Ok(None),
                Some((s, a, kept)) => {
                    (step, at) = (s, a);
                    *places = kept;
                }
            }
        }
    }
}

/// `text.match(new RegExp(pattern))`: where the first match is, `None` inside
/// for no match, outside for what is not supported.
pub fn first_match(text: &[u16], pattern: &[u16]) -> Option<Option<(usize, usize)>> {
    // The groups of the whole pattern are counted first: `\2(a)(b)`.
    let mut parser = Parser {
        text: pattern,
        at: 0,
        opened: 0,
        groups: usize::MAX,
        names: Vec::new(),
        depth: 0,
    };
    parser.either()?;
    let groups = parser.opened;
    let mut parser = Parser {
        text: pattern,
        at: 0,
        opened: 0,
        groups,
        names: Vec::new(),
        depth: 0,
    };
    let node = parser.either()?;
    if parser.at != pattern.len() {
        return None;
    }
    let mut program = Program {
        steps: Vec::new(),
        places: 2 * groups + 2,
    };
    program.add(&node)?;
    program.steps.push(Step::Done);
    let mut budget = SEARCH;
    for from in 0..=text.len() {
        let mut places = vec![None; program.places];
        match program.run(0, from, text, &mut places, &mut budget) {
            Ok(Some(end)) => return Some(Some((from, end))),
            Ok(None) => {}
            Err(()) => return None,
        }
    }
    Some(None)
}

#[cfg(test)]
mod tests {
    use super::first_match;

    fn find(text: &str, pattern: &str) -> Option<Option<String>> {
        let units = |s: &str| s.encode_utf16().collect::<Vec<u16>>();
        let text = units(text);
        let found = first_match(&text, &units(pattern))?;
        Some(found.map(|(a, b)| String::from_utf16_lossy(&text[a..b])))
    }

    #[test]
    fn as_javascript() {
        let found = |t: &str, p: &str| find(t, p).expect("a pattern").unwrap_or("-".into());
        assert_eq!(found("TWSE:2330", "[0-9]+$"), "2330");
        assert_eq!(found("aaa", "a*?$"), "aaa");
        assert_eq!(found("abcabc!", r"(abc)\1!"), "abcabc!");
        assert_eq!(found("foobar", "foo(?!baz)"), "foo");
        assert_eq!(found("foobar", "foo(?=baz)"), "-");
        assert_eq!(found("aXbX", "(?:(a)|(b)|X)+"), "aXbX");
        assert_eq!(found("ab", "(a*)*b"), "ab");
        assert_eq!(found("x{", "x{"), "x{");
        assert_eq!(found("a-b", r"[\w-]+"), "a-b");
        assert_eq!(found("abab", "(?:ab){2,3}"), "abab");
        assert_eq!(found("one two", r"\btwo\b"), "two");
        assert_eq!(found("a\nb", "a.b"), "-");
        assert_eq!(found("", "[^]?"), "");
        // The group of an earlier turn is undefined: `\1` takes nothing.
        assert_eq!(found("ab", r"(?:(a)|b)*\1"), "ab");
        for refused in [
            "(",
            "a**",
            "[b-a]",
            "(?i)a",
            "(?<=a)b",
            "{2}",
            r"(?<n>a)\k<n>",
            "a{3,2}",
        ] {
            assert_eq!(find("aab", refused), None, "{refused}");
        }
    }
}
