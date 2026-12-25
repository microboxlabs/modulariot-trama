//! A package with its bindings: the trama-prep recipe and the boards to create.

use crate::manifest::{Control, Manifest, Severity, Step};
use crate::package::Package;
use crate::params::{self, Quote, Values, FILE};
use crate::problem::Problem;
use crate::template::{self, BoardTemplate, PROJECT};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use trama_prep::recipe::{Expects, Language, Node, Origin, SourceSpec, Spec, StepSpec, TableSpec};
use trama_prep::{sqltext, Recipe, RecipeQuery};

/// The connection of each system role and the value of each parameter; a missing
/// parameter takes its default.
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bindings {
    #[serde(default)]
    pub connections: BTreeMap<String, String>,
    #[serde(default)]
    pub parameters: BTreeMap<String, Value>,
}

impl Bindings {
    /// Every connection role bound to a stand-in id, every parameter at its default.
    pub(crate) fn placeholder(m: &Manifest) -> Bindings {
        let connections = m.systems.iter().filter(|s| s.kind != FILE).map(|s| (s.role.clone(), format!("conexion-{}", s.role))).collect();
        Bindings { connections, parameters: BTreeMap::new() }
    }
}

pub const QUERY_EVERY_S: u32 = 3600;
pub const QUERY_TIMEOUT_S: u32 = 60;
const X_PITCH: i64 = 420;
const ROW_PITCH: i64 = 190;
const BAND: i64 = 150;
const QUERY_H: i64 = 56;
const CONTROL_PITCH: i64 = 380;

/// The board id `prep_recipe` gives; the caller may set its own.
pub fn board_id(recipe: &str) -> String {
    let mut id = format!("receta-{recipe}");
    id.truncate(64);
    id
}

pub fn node_id(name: &str) -> String {
    format!("n_{name}")
}

pub fn query_id(source: &str) -> String {
    format!("q_{source}")
}

fn binding_problem(m: &Manifest, field: String, code: &str, message: String) -> Problem {
    Problem::new(&m.id, "", field, code, message)
}

pub(crate) fn resolve_parameters(m: &Manifest, b: &Bindings) -> Result<Values, Problem> {
    if let Some(name) = b.parameters.keys().find(|n| !m.parameters.iter().any(|p| &p.name == *n)) {
        return Err(binding_problem(m, format!("parameters.{name}"), "unknown_parameter", format!("Recipe \"{}\" has no parameter \"{name}\"", m.id)));
    }
    let mut values = BTreeMap::new();
    for p in &m.parameters {
        let v = b.parameters.get(&p.name).filter(|v| !v.is_null()).unwrap_or(&p.default);
        let text = params::render(p, v).map_err(|why| binding_problem(m, format!("parameters.{}", p.name), "bad_parameter", format!("Parameter \"{}\" {why}", p.name)))?;
        values.insert(p.name.clone(), (p.kind, text));
    }
    Ok(Values(values))
}

/// Connection id and query kind by role, for every role that reads a connection.
pub(crate) fn resolve_connections<'b>(m: &Manifest, b: &'b Bindings) -> Result<HashMap<String, (&'b str, &'static str)>, Problem> {
    if let Some(role) = b.connections.keys().find(|r| !m.systems.iter().any(|s| &s.role == *r)) {
        return Err(binding_problem(m, format!("connections.{role}"), "unknown_role", format!("Recipe \"{}\" has no system with role \"{role}\"", m.id)));
    }
    let mut out = HashMap::new();
    for s in &m.systems {
        let bound = b.connections.get(&s.role).map(|c| c.trim()).filter(|c| !c.is_empty());
        match (params::query_kind(&s.kind), bound) {
            (None, Some(_)) => return Err(binding_problem(m, format!("connections.{}", s.role), "file_role", format!("Role \"{}\" reads a file; it takes no connection", s.role))),
            (None, None) => {}
            (Some(_), None) => {
                return Err(binding_problem(m, format!("connections.{}", s.role), "missing_connection", format!("Bind role \"{}\" ({}, {}) to a connection", s.role, s.label, s.kind)));
            }
            (Some(kind), Some(id)) => {
                out.insert(s.role.clone(), (id, kind));
            }
        }
    }
    Ok(out)
}

/// Indexes of the steps in an order where each step follows the steps it reads;
/// steps on a cycle are left out.
pub(crate) fn step_order(m: &Manifest) -> Vec<usize> {
    let steps: HashSet<&str> = m.steps.iter().map(|s| s.name.as_str()).collect();
    let mut emitted: HashSet<&str> = HashSet::new();
    let mut done = vec![false; m.steps.len()];
    let mut order = Vec::with_capacity(m.steps.len());
    while let Some(i) = (0..m.steps.len()).find(|&i| !done[i] && m.steps[i].inputs.iter().all(|x| !steps.contains(x.as_str()) || emitted.contains(x.as_str()))) {
        done[i] = true;
        emitted.insert(&m.steps[i].name);
        order.push(i);
    }
    order
}

fn step_code(p: &Package, st: &Step, values: &Values) -> String {
    params::substitute(p.file(&st.code).unwrap_or_default().trim(), values, Quote::Sql)
}

impl Package {
    pub fn prep_recipe(&self, b: &Bindings) -> Result<Recipe, Problem> {
        let m = self.manifest();
        let values = resolve_parameters(m, b)?;
        let connections = resolve_connections(m, b)?;
        let mut nodes = Vec::new();
        let mut queries = BTreeMap::new();
        for s in &m.sources {
            let (origin, example) = match connections.get(&s.system) {
                Some((connection, kind)) => {
                    let text = params::substitute(s.statement.as_deref().unwrap_or_default(), &values, Quote::of_kind(kind));
                    queries.insert(query_id(&s.name), RecipeQuery { connection_id: connection.to_string(), text, parameters: Vec::new() });
                    (Origin::Query { query_id: Some(query_id(&s.name)) }, None)
                }
                None => (Origin::File { sheet: None, header_row: None, delimiter: None, encoding: None }, s.example.clone()),
            };
            let spec = SourceSpec { name: s.name.clone(), title: s.title.clone(), origin, expects: Some(Expects { columns: s.expects.clone(), note: None }), example };
            nodes.push(Node { id: node_id(&s.name), name: s.name.clone(), inputs: Vec::new(), spec: Spec::Source(spec) });
        }
        for i in step_order(m) {
            let st = &m.steps[i];
            let spec = StepSpec {
                name: st.name.clone(),
                title: st.title.clone(),
                technique: st.technique,
                says: st.says.clone(),
                language: Language::Sql,
                code: step_code(self, st, &values),
                main: st.main.clone(),
                key: st.key.clone(),
                checks: st.checks.clone(),
            };
            nodes.push(Node { id: node_id(&st.name), name: st.name.clone(), inputs: st.inputs.iter().map(|n| node_id(n)).collect(), spec: Spec::Step(spec) });
        }
        for t in &m.tables {
            let spec = TableSpec { name: t.name.clone(), title: Some(t.title.clone()), description: t.description.clone(), columns: t.columns.clone(), checks: t.checks.clone() };
            nodes.push(Node { id: node_id(&t.name), name: t.name.clone(), inputs: vec![node_id(&t.input)], spec: Spec::Table(spec) });
        }
        Ok(Recipe { version: 1, board: board_id(&m.id), nodes, queries })
    }

    /// The "Preparación" board: per source a query and its folded query node (none for a
    /// file), then the steps and tables, with their edges, laid out left to right.
    pub fn prep_board(&self, b: &Bindings) -> Result<BoardTemplate, Problem> {
        self.prep_board_unchecked(b)
    }

    pub(crate) fn prep_board_unchecked(&self, b: &Bindings) -> Result<BoardTemplate, Problem> {
        let m = self.manifest();
        let values = resolve_parameters(m, b)?;
        let connections = resolve_connections(m, b)?;
        let queried = m.sources.iter().any(|s| connections.contains_key(&s.system));
        let place = layout(m, queried);
        let at = |name: &str, h: i64| {
            let (col, row) = place.get(name).copied().unwrap_or_default();
            (col as i64 * X_PITCH, row as i64 * ROW_PITCH + (BAND - h) / 2)
        };
        let mut ops = Vec::new();
        for (i, s) in m.sources.iter().enumerate() {
            let (x, y) = at(&s.name, 104);
            let expects = json!({ "columns": s.expects });
            match connections.get(&s.system) {
                Some((connection, kind)) => {
                    let statement = params::substitute(s.statement.as_deref().unwrap_or_default(), &values, Quote::of_kind(kind));
                    ops.push(json!({ "op": "add_query", "ref": format!("q-{i}"), "connectionId": connection, "kind": kind, "statement": statement, "title": s.title, "everySeconds": QUERY_EVERY_S, "timeoutSeconds": QUERY_TIMEOUT_S }));
                    ops.push(json!({ "op": "add_node", "ref": format!("nq-{i}"), "kind": "query", "x": 0, "y": y + (104 - QUERY_H) / 2, "queryId": format!("q-{i}") }));
                    ops.push(json!({ "op": "add_node", "ref": s.name, "kind": "source", "x": x, "y": y, "spec": { "name": s.name, "title": s.title, "origin": { "type": "query" }, "expects": expects } }));
                    ops.push(json!({ "op": "add_edge", "from": format!("nq-{i}"), "to": s.name }));
                }
                None => {
                    let mut spec = json!({ "name": s.name, "title": s.title, "origin": { "type": "file" }, "expects": expects });
                    if let Some(example) = &s.example {
                        spec["example"] = json!(example);
                    }
                    ops.push(json!({ "op": "add_node", "ref": s.name, "kind": "source", "x": x, "y": y, "spec": spec }));
                }
            }
        }
        for i in step_order(m) {
            let st = &m.steps[i];
            let (x, y) = at(&st.name, 132);
            let mut spec = Map::new();
            spec.insert("name".into(), json!(st.name));
            spec.insert("title".into(), json!(st.title));
            spec.insert("technique".into(), json!(st.technique));
            spec.insert("says".into(), json!(st.says));
            spec.insert("language".into(), json!("sql"));
            spec.insert("code".into(), json!(step_code(self, st, &values)));
            if let Some(main) = &st.main {
                spec.insert("main".into(), json!(main));
            }
            if let Some(key) = &st.key {
                spec.insert("key".into(), json!(key));
            }
            if !st.checks.is_empty() {
                spec.insert("checks".into(), json!(st.checks));
            }
            ops.push(json!({ "op": "add_node", "ref": st.name, "kind": "step", "x": x, "y": y, "spec": spec }));
            for input in &st.inputs {
                ops.push(json!({ "op": "add_edge", "from": input, "to": st.name }));
            }
        }
        for t in &m.tables {
            let (x, y) = at(&t.name, 150);
            let mut spec = json!({ "name": t.name, "title": t.title, "description": t.description });
            if !t.columns.is_empty() {
                spec["columns"] = json!(t.columns);
            }
            if !t.checks.is_empty() {
                spec["checks"] = json!(t.checks);
            }
            ops.push(json!({ "op": "add_node", "ref": t.name, "kind": "table", "x": x, "y": y, "spec": spec }));
            ops.push(json!({ "op": "add_edge", "from": t.input, "to": t.name }));
        }
        Ok(BoardTemplate { title: format!("Preparación · {}", m.title), ops })
    }

    /// The analysis boards of `boards`, with the parameters in place.
    pub fn boards(&self, b: &Bindings) -> Result<Vec<BoardTemplate>, Problem> {
        let m = self.manifest();
        let values = resolve_parameters(m, b)?;
        m.boards
            .iter()
            .map(|path| {
                let text = self.file(path).ok_or_else(|| Problem::new(&m.id, path, "", "missing_file", format!("File {path} does not exist")))?;
                let tpl = template::parse(text).map_err(|why| Problem::new(&m.id, path, "", "bad_json", why))?;
                Ok(template::fill(&tpl, &values))
            })
            .collect()
    }

    /// The "Controles" board: per control a note and a live table of its findings,
    /// read from `proyecto`. `None` when the recipe has no controls.
    pub fn controls_board(&self) -> Option<BoardTemplate> {
        let m = self.manifest();
        if m.controls.is_empty() {
            return None;
        }
        let mut ops = Vec::new();
        for (i, c) in m.controls.iter().enumerate() {
            let y = i as i64 * CONTROL_PITCH;
            let severity = match c.severity {
                Severity::Critico => "[Crítico]{.red}",
                Severity::Aviso => "[Aviso]{.yellow}",
            };
            let text = format!("### {}\n\n{}\n\nSeveridad: **{severity}**. Cada fila es un hallazgo.", c.title, c.says);
            let header = |column: &str| c.labels.get(column).and_then(Value::as_str).unwrap_or(column).to_string();
            let mut spec = json!({ "label": c.title });
            if let [key] = c.key.as_slice() {
                spec["key"] = json!(header(key));
            }
            spec["formats"] = c.key.iter().map(|k| json!({ "column": header(k), "rules": [], "display": "code", "tone": false })).collect();
            ops.push(json!({ "op": "add_node", "ref": format!("nota-{i}"), "kind": "note", "x": 0, "y": y, "w": 360, "h": 320, "text": text }));
            ops.push(json!({ "op": "add_query", "ref": format!("q-{i}"), "connectionId": PROJECT, "kind": "SQL", "statement": board_statement(c), "title": c.title }));
            ops.push(json!({ "op": "add_node", "ref": format!("nq-{i}"), "kind": "query", "x": 400, "y": y + (320 - QUERY_H) / 2, "queryId": format!("q-{i}") }));
            ops.push(json!({ "op": "add_node", "ref": format!("vista-{i}"), "kind": "live", "x": 720, "y": y, "w": 960, "h": 320, "view": { "kind": "table", "spec": spec } }));
            ops.push(json!({ "op": "add_edge", "from": format!("nq-{i}"), "to": format!("vista-{i}") }));
        }
        Some(BoardTemplate { title: format!("Controles · {}", m.title), ops })
    }
}

/// The control's SELECT on its board: with `labels`, only those columns, under their headers.
fn board_statement(c: &Control) -> String {
    let sql = c.sql.trim();
    if c.labels.is_empty() {
        return sql.to_string();
    }
    let body = sqltext::one_statement(sql, "").unwrap_or(sql);
    let columns: Vec<String> = c.labels.iter().map(|(column, label)| format!("{} as {}", sqltext::ident(column), sqltext::ident(label.as_str().unwrap_or(column)))).collect();
    // The line breaks keep a trailing -- comment of the control from hiding the parenthesis.
    format!("select {} from (\n{body}\n)", columns.join(", "))
}

/// Column and row of each source, step and table. Sources take one row each, in order.
/// A node with one input continues its input's row; a node with several goes below
/// the rows it reads. A taken cell moves the node down.
fn layout(m: &Manifest, queried: bool) -> HashMap<&str, (usize, usize)> {
    let base = usize::from(queried);
    let mut at: HashMap<&str, (usize, usize)> = HashMap::new();
    let mut taken: HashSet<(usize, usize)> = HashSet::new();
    for (row, s) in m.sources.iter().enumerate() {
        at.insert(&s.name, (base, row));
        taken.insert((base, row));
    }
    let later: Vec<(&str, Vec<&str>)> = step_order(m)
        .into_iter()
        .map(|i| (m.steps[i].name.as_str(), m.steps[i].inputs.iter().map(String::as_str).collect()))
        .chain(m.tables.iter().map(|t| (t.name.as_str(), vec![t.input.as_str()])))
        .collect();
    let mut col: HashMap<&str, usize> = m.sources.iter().map(|s| (s.name.as_str(), base)).collect();
    for (name, inputs) in &later {
        let c = 1 + inputs.iter().filter_map(|i| col.get(i).copied()).max().unwrap_or(base);
        col.insert(name, c);
    }
    let mut order: Vec<usize> = (0..later.len()).collect();
    order.sort_by_key(|&k| (col[later[k].0], later[k].1.len() > 1, k));
    for k in order {
        let (name, inputs) = &later[k];
        let c = col[name];
        let rows: Vec<usize> = inputs.iter().filter_map(|i| at.get(i).map(|p| p.1)).collect();
        let mut row = match rows.as_slice() {
            [] => 0,
            [one] => *one,
            many => many.iter().max().copied().unwrap_or_default() + 1,
        };
        while taken.contains(&(c, row)) {
            row += 1;
        }
        taken.insert((c, row));
        at.insert(name, (c, row));
    }
    at
}
