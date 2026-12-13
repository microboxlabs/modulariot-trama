//! The recipe of a board: its prep nodes, their specs and the queries that feed
//! query sources. Validation (section 4), topological order and fingerprints.

use crate::error::{Error, Result};
use crate::types::{ColumnType, Manifest};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const MAX_SAYS: usize = 200;
pub const MAX_EXAMPLE_ROWS: usize = 50;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Recipe {
    pub version: u32,
    pub board: String,
    pub nodes: Vec<Node>,
    #[serde(default)]
    pub queries: BTreeMap<String, RecipeQuery>,
}

/// A query of the board that feeds a query source; the shape of a board query.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecipeQuery {
    pub connection_id: String,
    pub text: String,
    #[serde(default)]
    pub parameters: Vec<Value>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Source,
    Step,
    Table,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(try_from = "RawNode", into = "RawNode")]
pub struct Node {
    pub id: String,
    pub name: String,
    pub inputs: Vec<String>,
    pub spec: Spec,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Spec {
    Source(SourceSpec),
    Step(StepSpec),
    Table(TableSpec),
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawNode {
    id: String,
    kind: Kind,
    name: String,
    #[serde(default)]
    inputs: Vec<String>,
    spec: Value,
}

impl TryFrom<RawNode> for Node {
    type Error = String;
    fn try_from(raw: RawNode) -> std::result::Result<Self, String> {
        let bad = |e: serde_json::Error| format!("node {} has an invalid {:?} spec: {e}", raw.id, raw.kind);
        let spec = match raw.kind {
            Kind::Source => Spec::Source(serde_json::from_value(raw.spec.clone()).map_err(bad)?),
            Kind::Step => Spec::Step(serde_json::from_value(raw.spec.clone()).map_err(bad)?),
            Kind::Table => Spec::Table(serde_json::from_value(raw.spec.clone()).map_err(bad)?),
        };
        Ok(Node { id: raw.id, name: raw.name, inputs: raw.inputs, spec })
    }
}

impl From<Node> for RawNode {
    fn from(n: Node) -> Self {
        let kind = n.kind();
        let spec = match &n.spec {
            Spec::Source(s) => serde_json::to_value(s),
            Spec::Step(s) => serde_json::to_value(s),
            Spec::Table(s) => serde_json::to_value(s),
        }
        .unwrap_or(Value::Null);
        RawNode { id: n.id, kind, name: n.name, inputs: n.inputs, spec }
    }
}

impl Node {
    pub fn kind(&self) -> Kind {
        match self.spec {
            Spec::Source(_) => Kind::Source,
            Spec::Step(_) => Kind::Step,
            Spec::Table(_) => Kind::Table,
        }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceSpec {
    pub name: String,
    #[serde(default)]
    pub title: String,
    pub origin: Origin,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expects: Option<Expects>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub example: Option<Example>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Origin {
    File {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sheet: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        header_row: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delimiter: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        encoding: Option<String>,
    },
    Query {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query_id: Option<String>,
    },
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Expects {
    pub columns: Vec<ExpectedColumn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: ColumnType,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Example {
    pub rows: Vec<Vec<Value>>,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Technique {
    Clean,
    Join,
    Stack,
    Group,
    Compute,
    Filter,
    Reshape,
    Map,
    Program,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Sql,
    Python,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepSpec {
    pub name: String,
    #[serde(default)]
    pub title: String,
    pub technique: Technique,
    #[serde(default)]
    pub says: String,
    pub language: Language,
    pub code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<Check>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TableSpec {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub columns: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<Check>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum Check {
    Unique { columns: Vec<String> },
    Complete { columns: Vec<String> },
    Condition { sql: String, says: String },
}

fn valid_name(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty() && b.len() <= 63 && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

impl Recipe {
    pub fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.iter().find(|n| n.id == id)
    }

    /// Every rule of section 4 that the recipe breaks, each with its code and node.
    /// `published` are the manifests of the project's tables.
    pub fn problems(&self, published: &[Manifest]) -> Vec<Error> {
        let mut out = Vec::new();
        if self.version != 1 {
            out.push(Error::new("bad_recipe", format!("Recipe version {} is not supported; use 1", self.version)));
        }
        let ids: HashMap<&str, &Node> = self.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        if ids.len() != self.nodes.len() {
            out.push(Error::new("bad_recipe", "Two nodes of the recipe have the same id"));
        }
        let mut names = HashSet::new();
        for n in &self.nodes {
            let at = |e: Error| e.at(&n.id);
            if !valid_name(&n.name) {
                out.push(at(Error::new("bad_name", format!("Name \"{}\" must start with a lower-case letter and hold only a-z, 0-9 and _, at most 63 characters", n.name))));
            }
            if !names.insert(n.name.as_str()) {
                out.push(at(Error::new("duplicate_name", format!("Name \"{}\" is used by another node of this board", n.name))));
            }
            for i in &n.inputs {
                if !ids.contains_key(i.as_str()) {
                    out.push(at(Error::new("unknown_input", format!("Node \"{}\" reads node {i}, which is not in the recipe", n.name))));
                }
            }
            match &n.spec {
                Spec::Source(s) => {
                    if !n.inputs.is_empty() {
                        out.push(at(Error::new("source_has_input", format!("Source \"{}\" has inputs; a source has none", n.name))));
                    }
                    if let Origin::Query { query_id } = &s.origin {
                        if !query_id.as_ref().is_some_and(|q| self.queries.contains_key(q)) {
                            out.push(at(Error::new("source_needs_query", format!("Source \"{}\" reads a query, but no query of the board feeds it", n.name))));
                        }
                    }
                    if let Some(example) = &s.example {
                        let width = s.expects.as_ref().map(|e| e.columns.len());
                        if example.rows.len() > MAX_EXAMPLE_ROWS {
                            out.push(at(Error::new("bad_spec", format!("Source \"{}\" has {} example rows; at most {MAX_EXAMPLE_ROWS}", n.name, example.rows.len()))));
                        }
                        match width {
                            None => out.push(at(Error::new("bad_spec", format!("Source \"{}\" has example rows but no expected columns", n.name)))),
                            Some(w) => {
                                if let Some(i) = example.rows.iter().position(|r| r.len() != w) {
                                    out.push(at(Error::new("bad_spec", format!("Example row {} of source \"{}\" has {} values; it needs {w}, one per expected column", i + 1, n.name, example.rows[i].len()))));
                                }
                            }
                        }
                    }
                }
                Spec::Step(s) => {
                    if n.inputs.is_empty() {
                        out.push(at(Error::new("step_needs_input", format!("Step \"{}\" has no input", n.name))));
                    }
                    let input_names: Vec<&str> = n.inputs.iter().filter_map(|i| ids.get(i.as_str())).map(|i| i.name.as_str()).collect();
                    match &s.main {
                        Some(main) if !input_names.contains(&main.as_str()) => {
                            out.push(at(Error::new("unknown_main", format!("Step \"{}\" counts rows of \"{main}\", which is not one of its inputs ({})", n.name, input_names.join(", ")))));
                        }
                        None if s.key.is_some() && n.inputs.len() > 1 => {
                            out.push(at(Error::new("unknown_main", format!("Step \"{}\" has a key and several inputs; name the input it keeps rows of in main", n.name))));
                        }
                        _ => {}
                    }
                    if s.says.chars().count() > MAX_SAYS {
                        out.push(at(Error::new("bad_spec", format!("What step \"{}\" says is longer than {MAX_SAYS} characters", n.name))));
                    }
                    if s.key.as_ref().is_some_and(Vec::is_empty) {
                        out.push(at(Error::new("bad_spec", format!("The key of step \"{}\" names no column", n.name))));
                    }
                    out.extend(check_problems(&s.checks, &n.name).into_iter().map(at));
                }
                Spec::Table(t) => {
                    let input = n.inputs.first().and_then(|i| ids.get(i.as_str()));
                    if n.inputs.len() != 1 || input.is_some_and(|i| i.kind() == Kind::Table) {
                        out.push(at(Error::new("table_one_input", format!("Table \"{}\" needs exactly one input, a source or a step", n.name))));
                    }
                    if let Some(m) = published.iter().find(|m| m.name == n.name && m.board != self.board) {
                        out.push(at(Error::new("table_name_taken", format!("Table name \"{}\" is already published by board {}", n.name, m.board))));
                    }
                    out.extend(check_problems(&t.checks, &n.name).into_iter().map(at));
                }
            }
        }
        if let Err(e) = self.order() {
            out.push(e);
        }
        out
    }

    /// Fails with the first problem.
    pub fn validate(&self, published: &[Manifest]) -> Result<()> {
        match self.problems(published).into_iter().next() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    /// Node indexes in topological order, ties in recipe order; `cycle` names the nodes on one.
    pub fn order(&self) -> Result<Vec<usize>> {
        let index: HashMap<&str, usize> = self.nodes.iter().enumerate().map(|(i, n)| (n.id.as_str(), i)).collect();
        let mut pending: Vec<usize> = self.nodes.iter().map(|n| n.inputs.iter().filter(|i| index.contains_key(i.as_str())).count()).collect();
        let mut done = vec![false; self.nodes.len()];
        let mut order = Vec::with_capacity(self.nodes.len());
        while order.len() < self.nodes.len() {
            let Some(next) = (0..self.nodes.len()).find(|&i| !done[i] && pending[i] == 0) else {
                let names: Vec<&str> = (0..self.nodes.len()).filter(|&i| !done[i]).map(|i| self.nodes[i].name.as_str()).collect();
                return Err(Error::new("cycle", format!("Nodes {} feed each other in a cycle", names.join(", "))));
            };
            done[next] = true;
            order.push(next);
            let id = &self.nodes[next].id;
            for (i, n) in self.nodes.iter().enumerate() {
                pending[i] -= n.inputs.iter().filter(|x| *x == id).count();
            }
        }
        Ok(order)
    }

    /// Ids of the nodes downstream of `id`, not including it.
    pub fn descendants(&self, id: &str) -> HashSet<String> {
        let mut out = HashSet::new();
        let mut stack = vec![id.to_string()];
        while let Some(cur) = stack.pop() {
            for n in self.nodes.iter().filter(|n| n.inputs.contains(&cur)) {
                if out.insert(n.id.clone()) {
                    stack.push(n.id.clone());
                }
            }
        }
        out
    }

    /// Ids of the nodes upstream of `id`, not including it.
    pub fn ancestors(&self, id: &str) -> HashSet<String> {
        let mut out = HashSet::new();
        let mut stack = vec![id.to_string()];
        while let Some(cur) = stack.pop() {
            if let Some(n) = self.node(&cur) {
                for i in &n.inputs {
                    if out.insert(i.clone()) {
                        stack.push(i.clone());
                    }
                }
            }
        }
        out
    }

    /// Fingerprint of every node: SHA-256 of the spec fields that change its result,
    /// the names and fingerprints of its inputs and, for a source, `loads[id]` (its
    /// current load id). Call on a recipe whose order is valid.
    pub fn fingerprints(&self, loads: &HashMap<String, String>) -> HashMap<String, String> {
        let mut out: HashMap<String, String> = HashMap::new();
        for i in self.order().unwrap_or_default() {
            let n = &self.nodes[i];
            let inputs: Vec<Value> = n
                .inputs
                .iter()
                .map(|id| json!([self.node(id).map(|x| x.name.as_str()), out.get(id)]))
                .collect();
            let own = match &n.spec {
                Spec::Source(s) => json!({
                    "origin": match s.origin { Origin::File { .. } => "file", Origin::Query { .. } => "query" },
                    "expects": s.expects.as_ref().map(|e| &e.columns),
                    "example": s.example,
                    "load": loads.get(&n.id),
                }),
                Spec::Step(s) => json!({ "language": s.language, "code": s.code, "main": s.main, "key": s.key, "checks": s.checks }),
                Spec::Table(t) => json!({ "name": n.name, "spec": t }),
            };
            let text = json!({ "kind": n.kind(), "own": own, "inputs": inputs }).to_string();
            out.insert(n.id.clone(), Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect());
        }
        out
    }
}

fn check_problems(checks: &[Check], node: &str) -> Vec<Error> {
    let mut out = Vec::new();
    for (i, c) in checks.iter().enumerate() {
        let empty = match c {
            Check::Unique { columns } | Check::Complete { columns } => columns.is_empty(),
            Check::Condition { sql, .. } => sql.trim().is_empty(),
        };
        if empty {
            out.push(Error::new("bad_spec", format!("Check {} of \"{node}\" names nothing to check", i + 1)));
        }
    }
    out
}

#[cfg(test)]
mod tests;
