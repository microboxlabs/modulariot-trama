//! The SELECT list and FROM object of a SOQL statement, to name and type its columns. Salesforce
//! checks the statement itself; `parse` gives `None` for one it does not follow.

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    /// A name, dotted for a relationship path.
    Word(String),
    Open,
    Close,
    Comma,
    Other,
}

/// Words after the FROM object that are not its alias.
const CLAUSES: &[&str] = &["WHERE", "WITH", "GROUP", "ORDER", "LIMIT", "OFFSET", "FOR", "UPDATE", "USING", "HAVING"];
const AGGREGATES: &[&str] = &["COUNT", "COUNT_DISTINCT", "SUM", "AVG", "MIN", "MAX"];

#[derive(Debug, PartialEq)]
pub(super) enum Item {
    /// `Name`, `Account.Owner.Name`; an alias only in an aggregate query.
    Field { path: Vec<String>, alias: Option<String> },
    /// `SUM(Amount) total`, `toLabel(Status)`, `COUNT()`: the function in capitals and its field.
    Call { function: String, field: Option<Vec<String>>, alias: Option<String>, empty: bool },
    /// `(SELECT … FROM Contacts)`: the child relationship.
    Children(String),
    /// `FIELDS(ALL)`, `FIELDS(STANDARD)`, `FIELDS(CUSTOM)`.
    Fields(String),
    /// `TYPEOF … END` and anything else.
    Other,
}

#[derive(Debug, PartialEq)]
pub(super) struct Select {
    pub object: String,
    pub items: Vec<Item>,
    pub grouped: bool,
}

impl Select {
    /// `SELECT COUNT() FROM …`: Salesforce answers the count in `totalSize`, with no records.
    pub fn count_only(&self) -> bool {
        matches!(self.items.as_slice(), [Item::Call { function, empty: true, .. }] if function == "COUNT")
    }

    /// Rows are `AggregateResult`s: one per group, keyed by alias, `exprN` or field name.
    pub fn aggregate(&self) -> bool {
        self.grouped || self.items.iter().any(|i| matches!(i, Item::Call { function, empty: false, .. } if AGGREGATES.contains(&function.as_str())))
    }
}

fn word(t: &Tok, w: &str) -> bool {
    matches!(t, Tok::Word(x) if x.eq_ignore_ascii_case(w))
}

fn name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn quoted_end(chars: &[char], mut i: usize) -> usize {
    i += 1;
    while i < chars.len() && chars[i] != '\'' {
        i += if chars[i] == '\\' { 2 } else { 1 };
    }
    i + 1
}

fn word_end(chars: &[char], mut i: usize) -> usize {
    while i < chars.len() && (name_char(chars[i]) || (chars[i] == '.' && chars.get(i + 1).is_some_and(|n| n.is_ascii_alphabetic() || *n == '_'))) {
        i += 1;
    }
    i
}

fn tokens(text: &str) -> Vec<Tok> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
        } else if c == '\'' {
            i = quoted_end(&chars, i);
            out.push(Tok::Other);
        } else if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            i = word_end(&chars, i);
            out.push(Tok::Word(chars[start..i].iter().collect()));
        } else {
            out.push(match c {
                '(' => Tok::Open,
                ')' => Tok::Close,
                ',' => Tok::Comma,
                _ => Tok::Other,
            });
            i += 1;
            if c.is_ascii_digit() {
                while i < chars.len() && (name_char(chars[i]) || matches!(chars[i], '.' | '-' | ':' | '+')) {
                    i += 1;
                }
            }
        }
    }
    out
}

/// The index of the `)` closing the `(` at `open`.
fn closing(toks: &[Tok], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (i, t) in toks.iter().enumerate().skip(open) {
        match t {
            Tok::Open => depth += 1,
            Tok::Close => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
    }
    None
}

fn path(word: &str, from_alias: Option<&str>) -> Vec<String> {
    let mut p: Vec<String> = word.split('.').map(str::to_string).collect();
    if p.len() > 1 && from_alias.is_some_and(|a| a.eq_ignore_ascii_case(&p[0])) {
        p.remove(0);
    }
    p
}

/// The innermost field of a call's arguments: `Amount` in `FORMAT(convertCurrency(Amount))`.
fn first_field(args: &[Tok]) -> Option<&str> {
    args.iter().enumerate().find_map(|(i, t)| match t {
        Tok::Word(w) if args.get(i + 1) != Some(&Tok::Open) => Some(w.as_str()),
        _ => None,
    })
}

fn item(toks: &[Tok], from_alias: Option<&str>) -> Item {
    match toks {
        [Tok::Word(w)] => Item::Field { path: path(w, from_alias), alias: None },
        [Tok::Word(w), Tok::Word(a)] if !word(&toks[0], "TYPEOF") => Item::Field { path: path(w, from_alias), alias: Some(a.clone()) },
        [Tok::Open, ..] if closing(toks, 0) == Some(toks.len() - 1) => {
            let inner = &toks[1..toks.len() - 1];
            let mut depth = 0usize;
            for (i, t) in inner.iter().enumerate() {
                match t {
                    Tok::Open => depth += 1,
                    Tok::Close => depth = depth.saturating_sub(1),
                    t if depth == 0 && word(t, "FROM") => {
                        if let Some(Tok::Word(rel)) = inner.get(i + 1) {
                            return Item::Children(rel.rsplit('.').next().unwrap_or(rel).to_string());
                        }
                    }
                    _ => {}
                }
            }
            Item::Other
        }
        [Tok::Word(f), Tok::Open, Tok::Word(k), Tok::Close] if f.eq_ignore_ascii_case("FIELDS") => Item::Fields(k.to_ascii_uppercase()),
        [Tok::Word(f), Tok::Open, ..] if !f.eq_ignore_ascii_case("TYPEOF") => {
            let Some(close) = closing(toks, 1) else { return Item::Other };
            let alias = match &toks[close + 1..] {
                [] => None,
                [Tok::Word(a)] => Some(a.clone()),
                _ => return Item::Other,
            };
            let field = first_field(&toks[2..close]).map(|w| path(w, from_alias));
            Item::Call { function: f.to_ascii_uppercase(), field, alias, empty: close == 2 }
        }
        _ => Item::Other,
    }
}

pub(super) fn parse(text: &str) -> Option<Select> {
    let toks = tokens(text);
    if !toks.first().is_some_and(|t| word(t, "SELECT")) {
        return None;
    }
    let (mut items, mut current, mut depth) = (Vec::new(), Vec::new(), 0usize);
    let mut i = 1;
    let from = loop {
        let t = toks.get(i)?;
        match t {
            Tok::Open => depth += 1,
            Tok::Close => depth = depth.checked_sub(1)?,
            Tok::Comma if depth == 0 => {
                items.push(std::mem::take(&mut current));
                i += 1;
                continue;
            }
            t if depth == 0 && word(t, "FROM") => break i,
            _ => {}
        }
        current.push(t.clone());
        i += 1;
    };
    items.push(current);
    let Some(Tok::Word(object)) = toks.get(from + 1) else { return None };
    let alias = match toks.get(from + 2) {
        Some(Tok::Word(a)) if !CLAUSES.iter().any(|c| a.eq_ignore_ascii_case(c)) => Some(a.as_str()),
        _ => None,
    };
    let mut depth = 0usize;
    let mut grouped = false;
    for (i, t) in toks.iter().enumerate().skip(from) {
        match t {
            Tok::Open => depth += 1,
            Tok::Close => depth = depth.saturating_sub(1),
            t if depth == 0 && word(t, "GROUP") && toks.get(i + 1).is_some_and(|n| word(n, "BY")) => grouped = true,
            _ => {}
        }
    }
    let items = items.iter().map(|t| item(t, alias)).collect();
    Some(Select { object: object.clone(), items, grouped })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn field(p: &str) -> Item {
        Item::Field { path: p.split('.').map(str::to_string).collect(), alias: None }
    }

    #[test]
    fn reads_fields_relationships_calls_and_subqueries() {
        let s = parse("select Id, a.Name, Account.Owner.Name, toLabel(StageName), FORMAT(convertCurrency(Amount)) amt, (SELECT Id FROM a.OpportunityLineItems WHERE Quantity > 1), FIELDS(standard)\nFROM Opportunity a WHERE Name LIKE 'x, FROM y' AND CloseDate = LAST_N_DAYS:30 ORDER BY Name").unwrap();
        assert_eq!(s.object, "Opportunity");
        assert!(!s.grouped && !s.aggregate() && !s.count_only());
        assert_eq!(
            s.items,
            [
                field("Id"),
                field("Name"),
                field("Account.Owner.Name"),
                Item::Call { function: "TOLABEL".into(), field: Some(vec!["StageName".into()]), alias: None, empty: false },
                Item::Call { function: "FORMAT".into(), field: Some(vec!["Amount".into()]), alias: Some("amt".into()), empty: false },
                Item::Children("OpportunityLineItems".into()),
                Item::Fields("STANDARD".into()),
            ]
        );
    }

    #[test]
    fn tells_aggregates_and_count_only() {
        let s = parse("SELECT StageName, Account.Name acct, SUM(Amount), COUNT(Id) n FROM Opportunity WHERE CreatedDate > 2024-01-01T00:00:00Z GROUP BY StageName, Account.Name").unwrap();
        assert!(s.grouped && s.aggregate());
        assert_eq!(s.items[1], Item::Field { path: vec!["Account".into(), "Name".into()], alias: Some("acct".into()) });
        assert!(parse("SELECT MAX(CloseDate) FROM Opportunity").unwrap().aggregate());
        assert!(parse("SELECT COUNT() FROM Lead WHERE IsConverted = true").unwrap().count_only());
        assert!(!parse("SELECT COUNT(Id) FROM Lead").unwrap().count_only());
    }

    #[test]
    fn gives_none_or_other_for_what_it_does_not_follow() {
        assert_eq!(parse("FIND {Acme} RETURNING Account"), None);
        assert_eq!(parse("SELECT Id"), None);
        let s = parse("SELECT TYPEOF What WHEN Account THEN Phone ELSE Name END FROM Event").unwrap();
        assert_eq!(s.items, [Item::Other]);
    }
}
