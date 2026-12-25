//! Board templates `pizarras/<n>-<slug>.json`: the title and the board_patch
//! operations of one new board. The checks follow `src/mcp/patch.ts`.

use crate::params::{self, Quote, Values};
use crate::problem::Report;
use crate::validate::{placeholder_problems, sql_problem};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

pub const MAX_OPS: usize = 200;
pub const PROJECT: &str = "proyecto";
pub const MAX_TITLE: usize = 200;
const MAX_TEXT: usize = 20_000;
const MAX_STATEMENT: usize = 20_000;
const MAX_COORD: f64 = 1_000_000.0;
const MAX_SIZE: f64 = 4000.0;
const MIN_W: f64 = 96.0;
const MIN_H: f64 = 64.0;
const MAX_PARAMETERS: usize = 100;

/// One board: its title and the operations that fill it, in board_patch form.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct BoardTemplate {
    pub title: String,
    pub ops: Vec<Value>,
}

pub const VIEW_KINDS: &[&str] = &[
    "timeseries", "heatmap", "indicator", "ranking", "beeswarm", "stream", "bars", "scatter", "histogram", "donut", "waffle", "plot", "box", "candle", "arrow", "hexbin",
    "density", "cells", "horizon", "treemap", "sankey", "graph", "table", "matrix", "map", "timeline",
];
const STYLE: &[(&str, &[&str])] = &[
    ("background", &["default", "gray", "blue", "green", "yellow", "rose", "purple"]),
    ("font", &["sans", "serif", "mono"]),
    ("size", &["small", "normal", "large", "xlarge"]),
    ("align", &["left", "center", "right"]),
];
const PALETTES: &[&str] = &["trama", "mar", "tierra", "bosque", "atardecer", "viva"];
const QUERY_FIELDS: &[&str] = &["connectionId", "statement", "path", "rows", "paging", "parameters", "everySeconds", "timeoutSeconds", "title", "paused"];
const NODE_FIELDS: &[&str] = &["x", "y", "w", "h", "text", "queryId", "view", "palette", "expanded", "filter", "spec"];

fn op_fields(op: &str) -> Option<Vec<&'static str>> {
    let mut out = vec!["op"];
    match op {
        "add_node" => out.extend(["ref", "kind"].iter().chain(NODE_FIELDS).chain(STYLE.iter().map(|(k, _)| k))),
        "add_query" => out.extend(["ref", "kind"].iter().chain(QUERY_FIELDS)),
        "add_edge" => out.extend(["ref", "from", "to"]),
        "set_palette" => out.push("palette"),
        _ => return None,
    }
    Some(out)
}

/// Fields a node of `kind` takes besides op, ref, kind, x and y.
fn kind_fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "query" => &["queryId", "expanded", "w", "h"],
        "live" => &["view", "palette", "w", "h"],
        "note" => &["text", "w", "h", "background", "font", "size", "align"],
        _ => &["filter", "w", "h"],
    }
}

#[derive(Clone, PartialEq)]
enum Ref {
    Query,
    Node(String),
    Edge,
}

/// What validation needs from a template besides its own problems.
pub(crate) struct Parsed {
    /// `ops[i].statement` and its text with parameter defaults, per add_query.
    pub statements: Vec<(String, String)>,
}

/// Each string under `v` that holds a placeholder, with its field path.
fn placeholder_strings<'v>(v: &'v Value, at: &str, out: &mut Vec<(String, &'v str)>) {
    match v {
        Value::String(s) if s.contains("{{") => out.push((at.to_string(), s)),
        Value::Array(items) => items.iter().enumerate().for_each(|(i, x)| placeholder_strings(x, &format!("{at}[{i}]"), out)),
        Value::Object(o) => o.iter().for_each(|(k, x)| placeholder_strings(x, &format!("{at}.{k}"), out)),
        _ => {}
    }
}

pub(crate) fn parse(text: &str) -> Result<BoardTemplate, String> {
    serde_json::from_str(text).map_err(|e| format!("A board template is {{\"title\", \"ops\"}}: {e}"))
}

/// The template's problems; `None` when it does not parse.
pub(crate) fn check(r: &mut Report, file: &str, text: &str, declared: &HashSet<&str>, used: &mut HashSet<String>, defaults: &Values) -> Option<Parsed> {
    let tpl = match parse(text) {
        Ok(t) => t,
        Err(why) => {
            r.add(file, "", "bad_json", why);
            return None;
        }
    };
    if tpl.title.trim().is_empty() || tpl.title.chars().count() > MAX_TITLE {
        r.add(file, "title", "bad_title", format!("title has 1 to {MAX_TITLE} characters"));
    }
    if tpl.ops.is_empty() {
        r.add(file, "ops", "empty", "A board template has one or more operations");
    } else if tpl.ops.len() > MAX_OPS {
        r.add(file, "ops", "too_many_ops", format!("{} operations; one patch takes at most {MAX_OPS}", tpl.ops.len()));
    }
    let mut found = Vec::new();
    if tpl.title.contains("{{") {
        found.push(("title".to_string(), tpl.title.as_str()));
    }
    for (i, op) in tpl.ops.iter().enumerate() {
        placeholder_strings(op, &format!("ops[{i}]"), &mut found);
    }
    for (field, s) in &found {
        placeholder_problems(r, file, field, s, declared, used);
    }
    let mut ops = Ops { r, file, defaults, refs: HashMap::new(), held: HashSet::new(), queries: Vec::new(), lives: Vec::new(), fed: HashSet::new(), edges: HashSet::new(), statements: Vec::new() };
    for (i, op) in tpl.ops.iter().enumerate() {
        ops.op(i, op);
    }
    ops.finish();
    Some(Parsed { statements: ops.statements })
}

struct Ops<'r, 'a, 'd> {
    r: &'r mut Report<'a>,
    file: &'d str,
    defaults: &'d Values,
    refs: HashMap<String, Ref>,
    held: HashSet<String>,
    queries: Vec<(String, usize)>,
    lives: Vec<(String, usize)>,
    fed: HashSet<String>,
    edges: HashSet<(String, String)>,
    statements: Vec<(String, String)>,
}

impl Ops<'_, '_, '_> {
    fn add(&mut self, field: String, code: &str, message: impl Into<String>) {
        self.r.add(self.file, field, code, message);
    }

    fn op(&mut self, i: usize, op: &Value) {
        let at = format!("ops[{i}]");
        let Some(o) = op.as_object() else {
            return self.add(at, "bad_op", "An operation is an object with op");
        };
        let name = o.get("op").and_then(Value::as_str).unwrap_or_default();
        let Some(allowed) = op_fields(name) else {
            return self.add(format!("{at}.op"), "bad_op", format!("op \"{name}\" is not used in board templates; use add_query, add_node, add_edge or set_palette"));
        };
        let extra: Vec<&str> = o.keys().map(String::as_str).filter(|k| !allowed.contains(k)).collect();
        if !extra.is_empty() {
            self.add(at.clone(), "unknown_field", format!("Unknown field(s) for {name}: {}", extra.join(", ")));
        }
        let reference = self.reference(&at, o);
        match name {
            "add_query" => self.add_query(i, &at, o, reference),
            "add_node" => self.add_node(i, &at, o, reference),
            "add_edge" => self.add_edge(&at, o, reference),
            _ => self.palette(&at, o.get("palette"), true),
        }
    }

    fn reference(&mut self, at: &str, o: &Map<String, Value>) -> Option<String> {
        match o.get("ref") {
            None => None,
            Some(Value::String(s)) if !s.is_empty() && s.chars().count() <= 64 => {
                if self.refs.contains_key(s) {
                    self.add(format!("{at}.ref"), "duplicate_ref", format!("ref \"{s}\" is already used"));
                    None
                } else {
                    Some(s.clone())
                }
            }
            Some(_) => {
                self.add(format!("{at}.ref"), "invalid_ref", "ref is a string of 1 to 64 characters");
                None
            }
        }
    }

    fn number(&mut self, at: &str, o: &Map<String, Value>, key: &str, min: f64, max: f64, integer: bool) {
        let Some(v) = o.get(key) else { return };
        let ok = v.as_f64().is_some_and(|n| n.is_finite() && (min..=max).contains(&n) && (!integer || n.fract() == 0.0));
        if !ok {
            let what = if integer { "an integer" } else { "a number" };
            self.add(format!("{at}.{key}"), "out_of_range", format!("{key} is {what} from {min} to {max}"));
        }
    }

    /// `palette` of a live node, or of set_palette when `set` (there null clears it).
    fn palette(&mut self, at: &str, v: Option<&Value>, set: bool) {
        match v {
            None if set => self.add(format!("{at}.palette"), "missing_field", "palette is required"),
            None => {}
            Some(Value::Null) if set => {}
            Some(Value::String(p)) if PALETTES.contains(&p.as_str()) => {}
            Some(_) => self.add(format!("{at}.palette"), "invalid_palette", format!("palette is one of {}", PALETTES.join(", "))),
        }
    }

    fn add_query(&mut self, i: usize, at: &str, o: &Map<String, Value>, reference: Option<String>) {
        if o.get("connectionId").and_then(Value::as_str) != Some(PROJECT) {
            self.add(format!("{at}.connectionId"), "not_project", format!("Board queries read the recipe's tables on the connection \"{PROJECT}\""));
        }
        if o.get("kind").is_some_and(|k| k != "SQL") {
            self.add(format!("{at}.kind"), "kind_mismatch", format!("Queries on \"{PROJECT}\" are SQL"));
        }
        let given: Vec<&str> = ["path", "rows", "paging"].into_iter().filter(|k| o.contains_key(*k)).collect();
        if !given.is_empty() {
            self.add(at.to_string(), "kind_mismatch", format!("{}: a SQL query takes statement", given.join(", ")));
        }
        match o.get("statement").and_then(Value::as_str) {
            Some(s) if !s.trim().is_empty() && s.chars().count() <= MAX_STATEMENT => {
                let filled = params::substitute(s, self.defaults, Quote::Sql);
                if let Some(why) = sql_problem(&filled, "The statement") {
                    self.add(format!("{at}.statement"), "bad_sql", why);
                }
                self.statements.push((format!("{at}.statement"), filled));
            }
            _ => self.add(format!("{at}.statement"), "invalid_statement", format!("statement is one SELECT of 1 to {MAX_STATEMENT} characters")),
        }
        self.number(at, o, "everySeconds", 10.0, 86_400.0, true);
        self.number(at, o, "timeoutSeconds", 5.0, 120.0, true);
        if o.get("title").is_some_and(|t| !t.as_str().is_some_and(|t| t.trim().chars().count() <= MAX_TITLE)) {
            self.add(format!("{at}.title"), "invalid_title", format!("title is a text of at most {MAX_TITLE} characters"));
        }
        if o.get("paused").is_some_and(|p| !p.is_boolean()) {
            self.add(format!("{at}.paused"), "invalid_field", "paused is true or false");
        }
        if o.get("parameters").is_some_and(|p| !p.as_array().is_some_and(|a| a.len() <= MAX_PARAMETERS)) {
            self.add(format!("{at}.parameters"), "invalid_parameters", format!("parameters is a list of at most {MAX_PARAMETERS}"));
        }
        match reference {
            Some(name) => {
                self.refs.insert(name.clone(), Ref::Query);
                self.queries.push((name, i));
            }
            None if !o.contains_key("ref") => self.add(format!("{at}.ref"), "missing_field", "An add_query of a template has a ref; its query node names it in queryId"),
            None => {}
        }
    }

    fn add_node(&mut self, i: usize, at: &str, o: &Map<String, Value>, reference: Option<String>) {
        let kind = o.get("kind").map_or(Some("note"), Value::as_str).unwrap_or_default();
        if ["source", "step", "table"].contains(&kind) {
            return self.add(format!("{at}.kind"), "prep_node", "Analysis boards read the recipe's tables through queries on proyecto; sources, steps and tables are on the preparation board");
        }
        if !["note", "query", "live", "filter"].contains(&kind) {
            return self.add(format!("{at}.kind"), "invalid_kind", "kind is note, query, live or filter");
        }
        for key in ["x", "y"] {
            if !o.contains_key(key) {
                self.add(format!("{at}.{key}"), "missing_field", format!("{key} is required"));
            }
            self.number(at, o, key, -MAX_COORD, MAX_COORD, false);
        }
        self.number(at, o, "w", MIN_W, MAX_SIZE, false);
        self.number(at, o, "h", MIN_H, MAX_SIZE, false);
        let takes = kind_fields(kind);
        for key in o.keys().filter(|k| NODE_FIELDS.contains(&k.as_str()) || STYLE.iter().any(|(s, _)| s == k)) {
            if !["x", "y"].contains(&key.as_str()) && !takes.contains(&key.as_str()) {
                self.add(format!("{at}.{key}"), "unknown_field", format!("A {kind} node takes no {key}"));
            }
        }
        match kind {
            "query" => self.query_node(at, o),
            "live" => self.live_node(i, at, o, reference.as_deref()),
            "note" => self.note(at, o),
            _ => {
                if o.get("filter").is_some_and(|f| !f.as_object().is_some_and(|f| f.keys().all(|k| k == "conditions" || k == "text"))) {
                    self.add(format!("{at}.filter"), "invalid_filter", "filter is {conditions?, text?}");
                }
            }
        }
        if let Some(name) = reference {
            self.refs.insert(name, Ref::Node(kind.to_string()));
        }
    }

    fn query_node(&mut self, at: &str, o: &Map<String, Value>) {
        let expanded = o.get("expanded").and_then(Value::as_bool).unwrap_or(false);
        if o.get("expanded").is_some_and(|e| !e.is_boolean()) {
            self.add(format!("{at}.expanded"), "invalid_field", "expanded is true or false");
        }
        if !expanded && (o.contains_key("w") || o.contains_key("h")) {
            self.add(at.to_string(), "unknown_field", "A folded query node has a fixed size; leave out w and h");
        }
        match o.get("queryId").and_then(Value::as_str) {
            None => self.add(format!("{at}.queryId"), "missing_field", "A query node names the ref of its add_query in queryId"),
            Some(q) if self.refs.get(q) != Some(&Ref::Query) => self.add(format!("{at}.queryId"), "unknown_query", format!("No add_query before this one has ref \"{q}\"")),
            Some(q) if !self.held.insert(q.to_string()) => self.add(format!("{at}.queryId"), "query_in_use", format!("Another query node holds query \"{q}\"")),
            Some(_) => {}
        }
    }

    fn live_node(&mut self, i: usize, at: &str, o: &Map<String, Value>, reference: Option<&str>) {
        self.palette(at, o.get("palette"), false);
        let view = o.get("view").and_then(Value::as_object);
        let ok = view.is_some_and(|v| v.keys().all(|k| k == "kind" || k == "spec") && v.get("spec").is_none_or(Value::is_object));
        if !ok {
            return self.add(format!("{at}.view"), "invalid_view", "view is {kind, spec} with spec an object");
        }
        let kind = view.and_then(|v| v.get("kind")).and_then(Value::as_str).unwrap_or_default();
        if !VIEW_KINDS.contains(&kind) {
            self.add(format!("{at}.view.kind"), "invalid_kind", format!("view.kind \"{kind}\" is not one of {}", VIEW_KINDS.join(", ")));
        }
        self.lives.push((reference.unwrap_or_default().to_string(), i));
    }

    fn note(&mut self, at: &str, o: &Map<String, Value>) {
        if !o.get("text").and_then(Value::as_str).is_some_and(|t| t.chars().count() <= MAX_TEXT) {
            self.add(format!("{at}.text"), "invalid_text", format!("A note has text of at most {MAX_TEXT} characters"));
        }
        for (key, values) in STYLE {
            if let Some(v) = o.get(*key) {
                if !v.as_str().is_some_and(|v| values.contains(&v)) {
                    self.add(format!("{at}.{key}"), "invalid_style", format!("{key} is one of {}", values.join(", ")));
                }
            }
        }
    }

    fn add_edge(&mut self, at: &str, o: &Map<String, Value>, reference: Option<String>) {
        let mut end = |key: &str| -> Option<(String, String)> {
            let name = o.get(key).and_then(Value::as_str).unwrap_or_default();
            match self.refs.get(name) {
                Some(Ref::Node(kind)) => Some((name.to_string(), kind.clone())),
                _ => {
                    self.r.add(self.file, format!("{at}.{key}"), "unknown_node", format!("No add_node before this one has ref \"{name}\""));
                    None
                }
            }
        };
        let (from, to) = (end("from"), end("to"));
        if let (Some((from, from_kind)), Some((to, to_kind))) = (from, to) {
            if from == to {
                self.add(at.to_string(), "self_edge", "An edge cannot connect a node to itself");
            } else if self.edges.contains(&(from.clone(), to.clone())) || self.edges.contains(&(to.clone(), from.clone())) {
                self.add(at.to_string(), "duplicate_edge", format!("Nodes \"{from}\" and \"{to}\" are already connected"));
            } else {
                if to_kind == "live" && (from_kind == "query" || from_kind == "filter") {
                    self.fed.insert(to.clone());
                }
                self.edges.insert((from, to));
            }
        }
        if let Some(name) = reference {
            self.refs.insert(name, Ref::Edge);
        }
    }

    fn finish(&mut self) {
        for (name, i) in std::mem::take(&mut self.queries) {
            if !self.held.contains(&name) {
                self.add(format!("ops[{i}]"), "query_without_node", format!("Query \"{name}\" needs a node: add_node with kind \"query\" and queryId \"{name}\""));
            }
        }
        for (name, i) in std::mem::take(&mut self.lives) {
            if name.is_empty() || !self.fed.contains(&name) {
                self.add(format!("ops[{i}]"), "live_without_query", "A live node shows the rows of a query or filter node: give it a ref and an edge from that node");
            }
        }
    }
}

/// The template with each `{{name}}` replaced: SQL quoting in query statements, the text as given elsewhere.
/// Fills the parameters of a board. The bounds of a colour rule (`min`, `max`) written as
/// "-{{umbral}}" become numbers once filled.
pub(crate) fn fill(tpl: &BoardTemplate, values: &Values) -> BoardTemplate {
    fn walk(v: &Value, values: &Values, quote: Quote) -> Value {
        match v {
            Value::String(s) => Value::String(params::substitute(s, values, quote)),
            Value::Array(items) => Value::Array(items.iter().map(|x| walk(x, values, quote)).collect()),
            Value::Object(o) => Value::Object(
                o.iter()
                    .map(|(k, x)| {
                        let filled = walk(x, values, if k == "statement" { Quote::Sql } else { quote });
                        let number = match (k.as_str(), &filled) {
                            ("min" | "max", Value::String(s)) => s.trim().parse::<f64>().ok().and_then(serde_json::Number::from_f64),
                            _ => None,
                        };
                        (k.clone(), number.map(Value::Number).unwrap_or(filled))
                    })
                    .collect(),
            ),
            other => other.clone(),
        }
    }
    BoardTemplate { title: params::substitute(&tpl.title, values, Quote::Plain), ops: tpl.ops.iter().map(|op| walk(op, values, Quote::Plain)).collect() }
}
