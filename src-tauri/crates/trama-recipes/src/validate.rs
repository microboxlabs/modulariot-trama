//! The rules of Contract 4 for one package and across the catalog. Every problem
//! names the file and the field it is in.

use crate::manifest::Expected;
use crate::package::Package;
use crate::params::{self, Quote, Values, FILE};
use crate::problem::{Problem, Report};
use crate::template;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use trama_prep::recipe::{Check, MAX_EXAMPLE_ROWS, MAX_SAYS};

pub const MANIFEST: &str = "receta.json";
pub const LEEME: &str = "LEEME.md";
pub const EXPECTED: &str = "pruebas/esperado.json";
pub const MAX_TITLE: usize = 80;
pub const MAX_SUMMARY: usize = 300;
pub const MAX_QUESTIONS: usize = 8;
pub const MAX_NODE_TITLE: usize = 200;
pub const MAX_DESCRIPTION: usize = 2000;
pub const MAX_COLUMN_TEXT: usize = 1000;

/// `^[a-z][a-z0-9_]{0,62}$`: names of sources, steps, tables, roles and parameters.
pub fn is_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 63 && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

/// `^[a-z][a-z0-9-]{2,62}$`.
pub fn is_recipe_id(s: &str) -> bool {
    let b = s.as_bytes();
    (3..=63).contains(&b.len()) && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// `^[a-z][a-z0-9_-]{0,62}$`: it goes into event keys, so no `/`.
pub fn is_control_id(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 63 && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
}

pub fn is_semver(s: &str) -> bool {
    let (rest, build) = s.split_once('+').map_or((s, None), |(r, b)| (r, Some(b)));
    let (core, pre) = rest.split_once('-').map_or((rest, None), |(c, p)| (c, Some(p)));
    let tags = |t: &str| !t.is_empty() && t.split('.').all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'));
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()) && (p.len() == 1 || !p.starts_with('0')))
        && pre.is_none_or(tags)
        && build.is_none_or(tags)
}

/// The first keyword of a SQL text, lower case, after comments and opening parentheses.
pub(crate) fn first_word(sql: &str) -> String {
    let mut s = sql;
    loop {
        let t = s.trim_start();
        if let Some(r) = t.strip_prefix("--") {
            s = r.split_once('\n').map_or("", |(_, rest)| rest);
        } else if let Some(r) = t.strip_prefix("/*") {
            s = r.split_once("*/").map_or("", |(_, rest)| rest);
        } else if let Some(r) = t.strip_prefix('(') {
            s = r;
        } else {
            return t.chars().take_while(char::is_ascii_alphabetic).collect::<String>().to_lowercase();
        }
    }
}

const SELECTS: &[&str] = &["select", "with", "from", "pivot", "unpivot", "values"];

/// One DuckDB SELECT, or what is wrong with it.
pub(crate) fn sql_problem(sql: &str, what: &str) -> Option<String> {
    if let Err(e) = trama_prep::sqltext::one_statement(sql, what) {
        return Some(e.message);
    }
    let word = first_word(sql);
    (!SELECTS.contains(&word.as_str())).then(|| format!("{what} must be one SELECT; it starts with \"{word}\""))
}

fn text(r: &mut Report, file: &str, field: &str, value: &str, max: usize) {
    if value.trim().is_empty() {
        r.add(file, field, "empty", format!("{field} is empty"));
    } else if value.chars().count() > max {
        r.add(file, field, "too_long", format!("{field} has {} characters; at most {max}", value.chars().count()));
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Source,
    Step,
    Table,
}

impl Kind {
    fn word(self) -> &'static str {
        match self {
            Kind::Source => "source",
            Kind::Step => "step",
            Kind::Table => "table",
        }
    }
}

/// Checks a statement in the query kind of its system.
fn statement_problem(kind: &str, text: &str, defaults: &Values) -> Option<String> {
    match kind {
        "SQL" => sql_problem(text, "The statement"),
        "SOQL" => (!first_word(text).eq("select")).then(|| "A SOQL statement starts with SELECT".to_string()),
        "ODATA" => {
            let path = text.split('?').next().unwrap_or_default();
            let segments: Vec<&str> = path.split('/').collect();
            let ok = !text.contains("://") && !path.starts_with('/') && segments.len() >= 2 && segments.iter().all(|s| !s.is_empty() && !s.contains(char::is_whitespace));
            (!ok).then(|| "An OData statement is <SERVICE>/<EntitySet>?$select=…, relative to the OData root".to_string())
        }
        "ODOO" => {
            let filled = params::substitute(text, defaults, Quote::Json);
            match serde_json::from_str::<Value>(&filled) {
                Err(e) => Some(format!("An Odoo statement is JSON: {e}")),
                Ok(v) => {
                    let model = v.get("model").and_then(Value::as_str).is_some_and(|m| !m.trim().is_empty());
                    let fields = v.get("fields").and_then(Value::as_array).is_some_and(|f| !f.is_empty() && f.iter().all(Value::is_string));
                    let domain = v.get("domain").is_none_or(Value::is_array);
                    let order = v.get("order").is_none_or(Value::is_string);
                    (!(v.is_object() && model && fields && domain && order))
                        .then(|| "An Odoo statement is {\"model\", \"fields\": [names], \"domain\"?: [...], \"order\"?}".to_string())
                }
            }
        }
        _ => None,
    }
}

fn check_checks(r: &mut Report, file: &str, field: &str, checks: &[Check]) {
    for (i, c) in checks.iter().enumerate() {
        let at = format!("{field}.checks[{i}]");
        match c {
            Check::Unique { columns } | Check::Complete { columns } if columns.is_empty() || columns.iter().any(|c| c.trim().is_empty()) => {
                r.add(file, at, "bad_check", "A unique or complete check names one or more columns");
            }
            Check::Condition { sql, says } => {
                if sql.trim().is_empty() {
                    r.add(file, &at, "bad_check", "A condition check needs its sql expression");
                }
                text(r, file, &format!("{at}.says"), says, MAX_SAYS);
            }
            _ => {}
        }
    }
}

/// Identifiers of `sql` that name recipe nodes, by kind.
fn named<'a>(sql: &str, names: &HashMap<&'a str, Kind>) -> Vec<(&'a str, Kind)> {
    let ids: HashSet<String> = trama_prep::sqltext::identifiers(sql).into_iter().collect();
    let mut out: Vec<(&str, Kind)> = names.iter().filter(|(n, _)| ids.contains(**n)).map(|(n, k)| (*n, *k)).collect();
    out.sort_by_key(|(name, _)| *name);
    out
}

/// A query on `proyecto` reads tables only: steps and sources are not published.
fn project_query_problems(r: &mut Report, file: &str, field: &str, sql: &str, names: &HashMap<&str, Kind>) {
    let hits = named(sql, names);
    for (name, kind) in &hits {
        if *kind != Kind::Table {
            r.add(file, field, "not_a_table", format!("The query reads {} \"{name}\"; boards and controls read the recipe's tables only", kind.word()));
        }
    }
    if !hits.iter().any(|(_, k)| *k == Kind::Table) {
        r.add(file, field, "no_table", "The query reads none of the recipe's tables");
    }
}

impl Package {
    /// Every problem of the package, in file order.
    pub(crate) fn check(&self) -> Vec<Problem> {
        let m = self.manifest();
        let mut r = Report::new(&m.id);
        self.check_head(&mut r);
        let defaults = params::defaults(&m.parameters);
        let mut used: HashSet<String> = HashSet::new();
        let names = self.check_names(&mut r);
        let roles: HashMap<&str, &str> = m.systems.iter().map(|s| (s.role.as_str(), s.kind.as_str())).collect();
        self.check_sources(&mut r, &roles, &defaults, &mut used);
        self.check_steps(&mut r, &names, &mut used);
        self.check_tables(&mut r, &names);
        self.check_reads(&mut r);
        self.check_boards(&mut r, &names, &mut used);
        self.check_controls(&mut r, &names);
        for (i, p) in m.parameters.iter().enumerate() {
            if !used.contains(&p.name) {
                r.add(MANIFEST, format!("parameters[{i}]"), "unused_parameter", format!("No statement, step or board uses parameter \"{}\"", p.name));
            }
        }
        self.check_files(&mut r);
        self.check_expected(&mut r);
        if let Ok(board) = self.prep_board_unchecked(&crate::Bindings::placeholder(m)) {
            if board.ops.len() > template::MAX_OPS {
                r.add(MANIFEST, "", "too_many_nodes", format!("The preparation board needs {} operations; one patch takes at most {}", board.ops.len(), template::MAX_OPS));
            }
        }
        r.out
    }

    fn check_head(&self, r: &mut Report) {
        let m = self.manifest();
        if m.format != 1 {
            r.add(MANIFEST, "format", "bad_format", format!("format {} is not supported; use 1", m.format));
        }
        if !is_recipe_id(&m.id) {
            r.add(MANIFEST, "id", "bad_id", format!("id \"{}\" must match ^[a-z][a-z0-9-]{{2,62}}$", m.id));
        } else if self.folder() != m.id {
            r.add(MANIFEST, "id", "bad_id", format!("id \"{}\" must be the name of its folder, \"{}\"", m.id, self.folder()));
        }
        if !is_semver(&m.version) {
            r.add(MANIFEST, "version", "bad_version", format!("version \"{}\" is not semver, such as 1.0.0", m.version));
        }
        text(r, MANIFEST, "title", &m.title, MAX_TITLE);
        text(r, MANIFEST, "summary", &m.summary, MAX_SUMMARY);
        if m.questions.is_empty() || m.questions.len() > MAX_QUESTIONS {
            r.add(MANIFEST, "questions", "bad_questions", format!("A recipe answers 1 to {MAX_QUESTIONS} questions; it lists {}", m.questions.len()));
        }
        for (i, q) in m.questions.iter().enumerate() {
            text(r, MANIFEST, &format!("questions[{i}]"), q, MAX_SUMMARY);
        }
        let mut roles = HashSet::new();
        for (i, s) in m.systems.iter().enumerate() {
            let at = format!("systems[{i}]");
            if !is_name(&s.role) {
                r.add(MANIFEST, format!("{at}.role"), "bad_name", format!("role \"{}\" must match ^[a-z][a-z0-9_]*$", s.role));
            } else if !roles.insert(s.role.as_str()) {
                r.add(MANIFEST, format!("{at}.role"), "duplicate_role", format!("Two systems have role \"{}\"", s.role));
            }
            if !params::known_type(&s.kind) {
                let types: Vec<&str> = params::TYPES.iter().map(|(t, _)| *t).collect();
                r.add(MANIFEST, format!("{at}.type"), "unknown_type", format!("type \"{}\" is not one of {}", s.kind, types.join(", ")));
            }
            text(r, MANIFEST, &format!("{at}.label"), &s.label, MAX_NODE_TITLE);
            if s.requires.is_empty() || s.requires.iter().any(|x| x.trim().is_empty()) {
                r.add(MANIFEST, format!("{at}.requires"), "empty", "requires lists the APIs, objects or models the system must give");
            }
        }
        if m.systems.is_empty() {
            r.add(MANIFEST, "systems", "empty", "A recipe reads at least one system");
        }
        let mut seen = HashSet::new();
        for (i, p) in m.parameters.iter().enumerate() {
            let at = format!("parameters[{i}]");
            if !is_name(&p.name) {
                r.add(MANIFEST, format!("{at}.name"), "bad_name", format!("Parameter name \"{}\" must match ^[a-z][a-z0-9_]{{0,62}}$", p.name));
            } else if !seen.insert(p.name.as_str()) {
                r.add(MANIFEST, format!("{at}.name"), "duplicate_name", format!("Two parameters are named \"{}\"", p.name));
            }
            text(r, MANIFEST, &format!("{at}.title"), &p.title, MAX_NODE_TITLE);
            if let Err(why) = params::render(p, &p.default) {
                r.add(MANIFEST, format!("{at}.default"), "bad_parameter", format!("The default of \"{}\" {why}", p.name));
            }
        }
    }

    /// Names of sources, steps and tables, which share one name space.
    fn check_names(&self, r: &mut Report) -> HashMap<&str, Kind> {
        let m = self.manifest();
        let mut names: HashMap<&str, Kind> = HashMap::new();
        let all = m.sources.iter().enumerate().map(|(i, s)| (format!("sources[{i}].name"), s.name.as_str(), Kind::Source))
            .chain(m.steps.iter().enumerate().map(|(i, s)| (format!("steps[{i}].name"), s.name.as_str(), Kind::Step)))
            .chain(m.tables.iter().enumerate().map(|(i, t)| (format!("tables[{i}].name"), t.name.as_str(), Kind::Table)));
        for (field, name, kind) in all {
            if !is_name(name) {
                r.add(MANIFEST, field, "bad_name", format!("Name \"{name}\" must match ^[a-z][a-z0-9_]{{0,62}}$"));
            } else if let Some(other) = names.get(name) {
                r.add(MANIFEST, field, "duplicate_name", format!("Name \"{name}\" is already used by a {}; sources, steps and tables share one name space", other.word()));
            } else {
                names.insert(name, kind);
            }
        }
        if m.sources.is_empty() {
            r.add(MANIFEST, "sources", "empty", "A recipe has at least one source");
        }
        if m.tables.is_empty() {
            r.add(MANIFEST, "tables", "empty", "A recipe publishes at least one table");
        }
        names
    }

    fn check_sources(&self, r: &mut Report, roles: &HashMap<&str, &str>, defaults: &Values, used: &mut HashSet<String>) {
        let m = self.manifest();
        let declared: HashSet<&str> = m.parameters.iter().map(|p| p.name.as_str()).collect();
        for (i, s) in m.sources.iter().enumerate() {
            let at = format!("sources[{i}]");
            text(r, MANIFEST, &format!("{at}.title"), &s.title, MAX_NODE_TITLE);
            match roles.get(s.system.as_str()) {
                None => r.add(MANIFEST, format!("{at}.system"), "unknown_role", format!("system \"{}\" is not the role of a system of the recipe", s.system)),
                Some(&FILE) => {
                    if s.statement.is_some() {
                        r.add(MANIFEST, format!("{at}.statement"), "statement_on_file", format!("Source \"{}\" reads a file; it has no statement", s.name));
                    }
                }
                Some(kind) => match s.statement.as_deref().filter(|t| !t.trim().is_empty()) {
                    None => r.add(MANIFEST, format!("{at}.statement"), "missing_statement", format!("Source \"{}\" reads a {kind} connection and needs its statement", s.name)),
                    Some(statement) => {
                        placeholder_problems(r, MANIFEST, &format!("{at}.statement"), statement, &declared, used);
                        if let Some(why) = params::query_kind(kind).and_then(|q| statement_problem(q, statement, defaults)) {
                            r.add(MANIFEST, format!("{at}.statement"), "bad_statement", why);
                        }
                    }
                },
            }
            if s.expects.is_empty() {
                r.add(MANIFEST, format!("{at}.expects"), "empty", format!("Source \"{}\" lists the columns it expects", s.name));
            }
            let mut columns = HashSet::new();
            for (j, c) in s.expects.iter().enumerate() {
                if c.name.trim().is_empty() {
                    r.add(MANIFEST, format!("{at}.expects[{j}].name"), "empty", "A column has a name");
                } else if !columns.insert(c.name.as_str()) {
                    r.add(MANIFEST, format!("{at}.expects[{j}].name"), "duplicate_column", format!("Column \"{}\" is listed twice", c.name));
                }
            }
            if let Some(example) = &s.example {
                if example.rows.len() > MAX_EXAMPLE_ROWS {
                    r.add(MANIFEST, format!("{at}.example.rows"), "bad_example", format!("{} example rows; at most {MAX_EXAMPLE_ROWS}", example.rows.len()));
                }
                if let Some(j) = example.rows.iter().position(|row| row.len() != s.expects.len()) {
                    r.add(MANIFEST, format!("{at}.example.rows[{j}]"), "bad_example", format!("The row has {} values; it needs {}, one per expected column", example.rows[j].len(), s.expects.len()));
                }
            }
        }
    }

    fn check_steps(&self, r: &mut Report, names: &HashMap<&str, Kind>, used: &mut HashSet<String>) {
        let m = self.manifest();
        let declared: HashSet<&str> = m.parameters.iter().map(|p| p.name.as_str()).collect();
        let sources: HashMap<&str, &crate::manifest::Source> = m.sources.iter().map(|s| (s.name.as_str(), s)).collect();
        for (i, st) in m.steps.iter().enumerate() {
            let at = format!("steps[{i}]");
            text(r, MANIFEST, &format!("{at}.title"), &st.title, MAX_NODE_TITLE);
            text(r, MANIFEST, &format!("{at}.says"), &st.says, MAX_SAYS);
            check_step_inputs(r, &at, st, names);
            match &st.main {
                Some(main) if !st.inputs.contains(main) => {
                    r.add(MANIFEST, format!("{at}.main"), "unknown_main", format!("main \"{main}\" is not one of the inputs of \"{}\"", st.name));
                }
                None if st.key.is_some() && st.inputs.len() > 1 => {
                    r.add(MANIFEST, format!("{at}.main"), "unknown_main", format!("Step \"{}\" has a key and several inputs; name the input it keeps rows of in main", st.name));
                }
                _ => {}
            }
            check_step_key(r, &at, st, &sources);
            check_checks(r, MANIFEST, &at, &st.checks);
            if !(st.code.starts_with("pasos/") && st.code.ends_with(".sql")) {
                r.add(MANIFEST, format!("{at}.code"), "bad_code_path", format!("code \"{}\" must be a file pasos/<name>.sql", st.code));
                continue;
            }
            let Some(code) = self.file(&st.code) else {
                r.add(MANIFEST, format!("{at}.code"), "missing_file", format!("File {} does not exist", st.code));
                continue;
            };
            if let Some(why) = sql_problem(code, &format!("The code of step \"{}\"", st.name)) {
                r.add(&st.code, "", "bad_sql", why);
            }
            placeholder_problems(r, &st.code, "", code, &declared, used);
            let hits = named(code, names);
            for input in &st.inputs {
                if !hits.iter().any(|(n, _)| n == input) {
                    r.add(&st.code, "", "unused_input", format!("Step \"{}\" does not read its input \"{input}\"", st.name));
                }
            }
            for (name, kind) in hits {
                if name != st.name && !st.inputs.iter().any(|i| i == name) {
                    r.add(&st.code, "", "unknown_input", format!("Step \"{}\" reads {} \"{name}\", which is not one of its inputs", st.name, kind.word()));
                }
            }
        }
        if let Some(cycle) = self.cycle() {
            r.add(MANIFEST, "steps", "cycle", format!("Steps {} feed each other in a cycle", cycle.join(", ")));
        }
    }

    /// Names of the steps on a cycle, if any.
    fn cycle(&self) -> Option<Vec<String>> {
        let m = self.manifest();
        let order: HashSet<usize> = crate::expand::step_order(m).into_iter().collect();
        (order.len() < m.steps.len()).then(|| m.steps.iter().enumerate().filter(|(i, _)| !order.contains(i)).map(|(_, s)| s.name.clone()).collect())
    }

    fn check_tables(&self, r: &mut Report, names: &HashMap<&str, Kind>) {
        let m = self.manifest();
        for (i, t) in m.tables.iter().enumerate() {
            let at = format!("tables[{i}]");
            text(r, MANIFEST, &format!("{at}.title"), &t.title, MAX_NODE_TITLE);
            text(r, MANIFEST, &format!("{at}.description"), &t.description, MAX_DESCRIPTION);
            match names.get(t.input.as_str()) {
                None => r.add(MANIFEST, format!("{at}.input"), "unknown_input", format!("Table \"{}\" reads \"{}\", which is not a source or step of the recipe", t.name, t.input)),
                Some(Kind::Table) => r.add(MANIFEST, format!("{at}.input"), "table_one_input", format!("Table \"{}\" reads table \"{}\"; its input is a source or a step", t.name, t.input)),
                Some(_) => {}
            }
            for (column, description) in &t.columns {
                text(r, MANIFEST, &format!("{at}.columns.{column}"), description, MAX_COLUMN_TEXT);
            }
            check_checks(r, MANIFEST, &at, &t.checks);
        }
    }

    /// Every source and step feeds a step or a table.
    fn check_reads(&self, r: &mut Report) {
        let m = self.manifest();
        let read: HashSet<&str> = m.steps.iter().flat_map(|s| s.inputs.iter().map(String::as_str)).chain(m.tables.iter().map(|t| t.input.as_str())).collect();
        for (i, s) in m.sources.iter().enumerate() {
            if !read.contains(s.name.as_str()) {
                r.add(MANIFEST, format!("sources[{i}]"), "unused_source", format!("No step or table reads source \"{}\"", s.name));
            }
        }
        for (i, s) in m.steps.iter().enumerate() {
            if !read.contains(s.name.as_str()) {
                r.add(MANIFEST, format!("steps[{i}]"), "unused_step", format!("No step or table reads step \"{}\"; publish it as a table or remove it", s.name));
            }
        }
    }

    fn check_boards(&self, r: &mut Report, names: &HashMap<&str, Kind>, used: &mut HashSet<String>) {
        let m = self.manifest();
        let defaults = params::defaults(&m.parameters);
        let declared: HashSet<&str> = m.parameters.iter().map(|p| p.name.as_str()).collect();
        let mut seen = HashSet::new();
        for (i, path) in m.boards.iter().enumerate() {
            let at = format!("boards[{i}]");
            if !(path.starts_with("pizarras/") && path.ends_with(".json")) {
                r.add(MANIFEST, at, "bad_board_path", format!("Board \"{path}\" must be a file pizarras/<n>-<slug>.json"));
                continue;
            }
            if !seen.insert(path.as_str()) {
                r.add(MANIFEST, at, "duplicate_board", format!("Board {path} is listed twice"));
                continue;
            }
            let Some(text) = self.file(path) else {
                r.add(MANIFEST, at, "missing_file", format!("File {path} does not exist"));
                continue;
            };
            let Some(parsed) = template::check(r, path, text, &declared, used, &defaults) else { continue };
            for (field, statement) in &parsed.statements {
                project_query_problems(r, path, field, statement, names);
            }
        }
    }

    fn check_controls(&self, r: &mut Report, names: &HashMap<&str, Kind>) {
        let m = self.manifest();
        let mut ids = HashSet::new();
        for (i, c) in m.controls.iter().enumerate() {
            let at = format!("controls[{i}]");
            if !is_control_id(&c.id) {
                r.add(MANIFEST, format!("{at}.id"), "bad_id", format!("Control id \"{}\" must match ^[a-z][a-z0-9_-]{{0,62}}$", c.id));
            } else if !ids.insert(c.id.as_str()) {
                r.add(MANIFEST, format!("{at}.id"), "duplicate_id", format!("Two controls have id \"{}\"", c.id));
            }
            text(r, MANIFEST, &format!("{at}.title"), &c.title, MAX_TITLE);
            text(r, MANIFEST, &format!("{at}.says"), &c.says, MAX_SUMMARY);
            text(r, MANIFEST, &format!("{at}.message"), &c.message, MAX_SUMMARY);
            if let Some(why) = sql_problem(&c.sql, &format!("The sql of control \"{}\"", c.id)) {
                r.add(MANIFEST, format!("{at}.sql"), "bad_sql", why);
            }
            if c.sql.contains("{{") {
                r.add(MANIFEST, format!("{at}.sql"), "unknown_parameter", "Controls take no parameters; they run on the published tables as written");
            }
            project_query_problems(r, MANIFEST, &format!("{at}.sql"), &c.sql, names);
            let mut key = HashSet::new();
            if c.key.is_empty() {
                r.add(MANIFEST, format!("{at}.key"), "bad_key", "key names the columns that identify a finding");
            }
            for (j, k) in c.key.iter().enumerate() {
                if k.trim().is_empty() || !key.insert(k.as_str()) {
                    r.add(MANIFEST, format!("{at}.key[{j}]"), "bad_key", format!("Key column \"{k}\" is empty or repeated"));
                }
                if !c.labels.is_empty() && !c.labels.contains_key(k) {
                    r.add(MANIFEST, format!("{at}.key[{j}]"), "missing_label", format!("Key column \"{k}\" has no label; the controls board shows only the labelled columns"));
                }
            }
            check_control_labels(r, &at, &c.labels);
            if let Some(why) = message_problem(&c.message) {
                r.add(MANIFEST, format!("{at}.message"), "bad_message", why);
            }
        }
    }

    /// Step files no step reads and board files no `boards` entry lists.
    fn check_files(&self, r: &mut Report) {
        let m = self.manifest();
        match self.file(LEEME) {
            None => r.add(LEEME, "", "missing_file", "The recipe has no LEEME.md"),
            Some(t) if t.trim().is_empty() => r.add(LEEME, "", "empty", "LEEME.md is empty"),
            _ => {}
        }
        for path in self.paths() {
            if path.starts_with("pasos/") && !m.steps.iter().any(|s| s.code == path) {
                r.add(path, "", "unused_file", format!("No step reads {path}"));
            }
            if path.starts_with("pizarras/") && !m.boards.iter().any(|b| b == path) {
                r.add(path, "", "unlisted_board", format!("{path} is not listed in boards of receta.json"));
            }
        }
    }

    fn check_expected(&self, r: &mut Report) {
        let Some(raw) = self.file(EXPECTED) else {
            r.add(EXPECTED, "", "missing_file", "The recipe has no pruebas/esperado.json");
            return;
        };
        let expected: Expected = match serde_json::from_str(raw) {
            Ok(e) => e,
            Err(e) => return r.add(EXPECTED, "", "bad_json", e.to_string()),
        };
        let m = self.manifest();
        for name in expected.tables.keys() {
            if !m.tables.iter().any(|t| &t.name == name) {
                r.add(EXPECTED, format!("tables.{name}"), "unknown_table", format!("\"{name}\" is not a table of the recipe"));
            }
        }
        for (i, v) in expected.values.iter().enumerate() {
            let at = format!("values[{i}]");
            text(r, EXPECTED, &format!("{at}.title"), &v.title, MAX_NODE_TITLE);
            if let Some(why) = sql_problem(&v.sql, "The sql") {
                r.add(EXPECTED, format!("{at}.sql"), "bad_sql", why);
            }
            if v.expected.is_array() || v.expected.is_object() {
                r.add(EXPECTED, format!("{at}.expected"), "bad_expected", "expected is one value: a number, a text, true, false or null");
            }
            if let Some(t) = v.tolerance {
                if !v.expected.is_number() || t < 0.0 || !t.is_finite() {
                    r.add(EXPECTED, format!("{at}.tolerance"), "bad_expected", "tolerance is a number of zero or more, for a number expected");
                }
            }
        }
    }
}

fn check_step_inputs(r: &mut Report, at: &str, st: &crate::manifest::Step, names: &HashMap<&str, Kind>) {
    if st.inputs.is_empty() {
        r.add(MANIFEST, format!("{at}.inputs"), "step_needs_input", format!("Step \"{}\" has no input", st.name));
    }
    let mut seen = HashSet::new();
    for (j, input) in st.inputs.iter().enumerate() {
        let field = format!("{at}.inputs[{j}]");
        match names.get(input.as_str()) {
            _ if input == &st.name => r.add(MANIFEST, field, "cycle", format!("Step \"{}\" reads itself", st.name)),
            None => r.add(MANIFEST, field, "unknown_input", format!("Step \"{}\" reads \"{input}\", which is not a source or step of the recipe", st.name)),
            Some(Kind::Table) => r.add(MANIFEST, field, "unknown_input", format!("Step \"{}\" reads table \"{input}\"; a table feeds no step", st.name)),
            Some(_) if !seen.insert(input.as_str()) => r.add(MANIFEST, field, "duplicate_input", format!("Step \"{}\" lists \"{input}\" twice", st.name)),
            Some(_) => {}
        }
    }
}

fn check_step_key(r: &mut Report, at: &str, st: &crate::manifest::Step, sources: &HashMap<&str, &crate::manifest::Source>) {
    let Some(key) = &st.key else { return };
    if key.is_empty() || key.iter().any(|k| k.trim().is_empty()) {
        r.add(MANIFEST, format!("{at}.key"), "bad_key", "key names one or more columns");
    }
    let main = st.main.as_deref().or_else(|| (st.inputs.len() == 1).then(|| st.inputs[0].as_str()));
    if let Some(source) = main.and_then(|n| sources.get(n)) {
        for (j, k) in key.iter().enumerate() {
            if !source.expects.iter().any(|c| &c.name == k) {
                r.add(MANIFEST, format!("{at}.key[{j}]"), "unknown_key", format!("Key column \"{k}\" is not a column source \"{}\" expects", source.name));
            }
        }
    }
}

fn check_control_labels(r: &mut Report, at: &str, labels: &serde_json::Map<String, Value>) {
    let mut headers = HashSet::new();
    for (column, label) in labels {
        let field = format!("{at}.labels.{column}");
        match label.as_str() {
            _ if column.trim().is_empty() => r.add(MANIFEST, field, "bad_label", "A label names a column of the control"),
            Some(h) if !h.trim().is_empty() && h.chars().count() <= MAX_TITLE => {
                if !headers.insert(h) {
                    r.add(MANIFEST, field, "duplicate_label", format!("Two columns have the label \"{h}\""));
                }
            }
            _ => r.add(MANIFEST, field, "bad_label", format!("A label is a text of 1 to {MAX_TITLE} characters")),
        }
    }
}

/// `{column}` placeholders of a control message: closed, non-empty.
fn message_problem(message: &str) -> Option<String> {
    let mut rest = message;
    while let Some(at) = rest.find(['{', '}']) {
        if rest.as_bytes()[at] == b'}' {
            return Some("The message has a } without its {".into());
        }
        let after = &rest[at + 1..];
        let Some(end) = after.find('}') else { return Some("A placeholder { of the message is not closed".into()) };
        let name = &after[..end];
        if name.trim().is_empty() || name.contains('{') {
            return Some("A placeholder {column} names a column of the control's rows".into());
        }
        rest = &after[end + 1..];
    }
    None
}

pub(crate) fn placeholder_problems(r: &mut Report, file: &str, field: &str, text: &str, declared: &HashSet<&str>, used: &mut HashSet<String>) {
    match params::placeholders(text) {
        Err(why) => r.add(file, field, "bad_placeholder", why),
        Ok(found) => {
            for name in found {
                if !declared.contains(name.as_str()) {
                    r.add(file, field, "unknown_parameter", format!("{{{{{name}}}}} names no parameter of the recipe"));
                }
                used.insert(name);
            }
        }
    }
}

/// Problems across packages: each package's own, and table names two recipes publish.
pub fn check_catalog(packages: &[Package]) -> Vec<Problem> {
    let mut out: Vec<Problem> = packages.iter().flat_map(|p| p.validate().err().unwrap_or_default()).collect();
    let mut owners: BTreeMap<&str, &str> = BTreeMap::new();
    let mut ids = HashSet::new();
    for p in packages {
        let m = p.manifest();
        if !ids.insert(m.id.as_str()) {
            out.push(Problem::new(&m.id, MANIFEST, "id", "duplicate_id", format!("Two recipes have id \"{}\"", m.id)));
        }
        for (i, t) in m.tables.iter().enumerate() {
            match owners.get(t.name.as_str()) {
                Some(other) if *other != m.id => out.push(Problem::new(&m.id, MANIFEST, format!("tables[{i}].name"), "table_name_taken", format!("Recipe \"{other}\" also publishes table \"{}\"; prefix table names with a short recipe tag", t.name))),
                _ => {
                    owners.insert(&t.name, &m.id);
                }
            }
        }
    }
    out
}
