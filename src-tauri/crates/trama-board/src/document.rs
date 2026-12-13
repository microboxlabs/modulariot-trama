//! Checks a board document (`miot-board` v5, see `src/board/document.ts`) received
//! from a client, and extracts what a server runs and serves from it.

use crate::assets;
use crate::live::{Parameter, Query, DEFAULT_TIMEOUT_S, MAX_INTERVAL_S, MAX_QUERIES, MAX_TIMEOUT_S, MIN_INTERVAL_S, MIN_TIMEOUT_S};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

pub const FORMAT: &str = "miot-board";
pub const VERSION: u64 = 5;
pub const MAX_NODES: usize = 5_000;
pub const MAX_EDGES: usize = 10_000;
pub const MAX_FRAMES: usize = 1_000;
pub const MAX_TITLE: usize = 200;
pub const MAX_ID: usize = 128;
const TOP: [&str; 11] = ["format", "version", "id", "title", "nodes", "edges", "frames", "queries", "createdAt", "updatedAt", "archivedAt"];

/// Why a document was refused: `field` is a JSON path such as `queries.q_1.refresh`.
#[derive(Debug, Clone, PartialEq)]
pub struct Invalid {
    pub field: String,
    pub message: String,
}

fn invalid(field: impl Into<String>, message: impl Into<String>) -> Invalid {
    Invalid { field: field.into(), message: message.into() }
}

#[derive(Debug, Clone, PartialEq)]
pub struct BoardQuery {
    pub query: Query,
    pub every_seconds: u64,
    pub timeout_seconds: u64,
    pub paused: bool,
}

/// A map's detail lookup: `query` runs with `parameter` bound to a key of column `key` in the latest reading of `source`.
#[derive(Debug, Clone, PartialEq)]
pub struct Lookup {
    pub source: String,
    pub key: String,
    pub query: String,
    pub parameter: String,
}

/// A checked document and what it uses.
#[derive(Debug, Clone)]
pub struct Board {
    pub id: String,
    pub title: String,
    pub queries: BTreeMap<String, BoardQuery>,
    pub connection_ids: BTreeSet<String>,
    pub assets: BTreeSet<String>,
    pub has_map: bool,
    /// By map node id, only lookups whose queries exist and declare the parameter.
    pub lookups: BTreeMap<String, Lookup>,
}

fn str_at<'a>(v: &'a Value, path: &[&str]) -> Option<&'a str> {
    path.iter().try_fold(v, |v, k| v.get(*k)).and_then(Value::as_str)
}

/// Upper bound of the condition list of a filter node (`src/board/filter.ts`).
pub const MAX_CONDITIONS: usize = 12;

/// The node that feeds `id` through `edge`, as `flowOf` in `src/board/query.ts` reads it: a query node feeds a
/// view or filter in either direction; a filter feeds a view in either direction and a filter along the edge.
fn input_through<'a>(nodes: &'a Map<String, Value>, edge: &'a Value, id: &str) -> Option<&'a str> {
    let (from, to) = (str_at(edge, &["from"])?, str_at(edge, &["to"])?);
    let other = if to == id { from } else if from == id { to } else { return None };
    let kind = |n: &str| nodes.get(n).and_then(|n| str_at(n, &["kind"]));
    match (kind(other)?, kind(id)?) {
        ("query", "live" | "filter") => Some(other),
        ("filter", "live") => Some(other),
        ("filter", "filter") if to == id => Some(other),
        _ => None,
    }
}

/// Source node ids a map's spec keeps a layer config for.
fn layer_sources(node: &Value) -> BTreeSet<&str> {
    node.pointer("/view/spec/layers").and_then(Value::as_array).into_iter().flatten().filter_map(|l| str_at(l, &["source"])).collect()
}

/// The input node `id` shows: for a map, its first input without a layer config (the others are layers); for
/// other nodes the last matching edge wins. Both as `src/board/query.ts` reads them.
fn input_of<'a>(nodes: &'a Map<String, Value>, edges: &'a Map<String, Value>, id: &str) -> Option<&'a str> {
    let mut ups = edges.values().filter_map(|e| input_through(nodes, e, id));
    let node = nodes.get(id)?;
    if str_at(node, &["kind"]) == Some("live") && str_at(node, &["view", "kind"]) == Some("map") {
        let layers = layer_sources(node);
        return ups.find(|u| !layers.contains(u));
    }
    ups.next_back()
}

/// The query id node `id` shows, through any filter nodes.
fn source_query<'a>(nodes: &'a Map<String, Value>, edges: &'a Map<String, Value>, id: &str) -> Option<&'a str> {
    let mut seen = BTreeSet::new();
    let mut at = id.to_string();
    while seen.insert(at.clone()) {
        let up = input_of(nodes, edges, &at)?;
        let n = nodes.get(up)?;
        if str_at(n, &["kind"]) == Some("query") {
            return str_at(n, &["queryId"]);
        }
        at = up.to_string();
    }
    None
}

/// The lookups of map nodes, each with the query its map shows through edges to a query node and any filters.
fn lookups(nodes: &Map<String, Value>, edges: &Map<String, Value>, queries: &BTreeMap<String, BoardQuery>) -> BTreeMap<String, Lookup> {
    let mut out = BTreeMap::new();
    for (id, n) in nodes {
        if str_at(n, &["kind"]) != Some("live") || str_at(n, &["view", "kind"]) != Some("map") {
            continue;
        }
        let spec = &n["view"]["spec"];
        let (Some(key), Some(query), Some(parameter)) = (str_at(spec, &["key"]), str_at(spec, &["detail", "lookup", "query"]), str_at(spec, &["detail", "lookup", "parameter"])) else { continue };
        if !queries.get(query).is_some_and(|q| q.query.parameters.iter().any(|p| p.name == parameter)) {
            continue;
        }
        if let Some(source) = source_query(nodes, edges, id) {
            out.insert(id.clone(), Lookup { source: source.into(), key: key.into(), query: query.into(), parameter: parameter.into() });
        }
    }
    out
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawRefresh {
    every_seconds: f64,
    #[serde(default)]
    timeout_seconds: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawQuery {
    connection_id: String,
    kind: String,
    #[serde(default)]
    statement: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    rows: Option<String>,
    #[serde(default)]
    paging: Option<dashboard_core::operations::Paging>,
    parameters: Vec<Parameter>,
    refresh: RawRefresh,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    paused: bool,
    #[serde(default)]
    legacy: Option<Value>,
}

pub fn is_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= MAX_ID && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.') && s.as_bytes()[0].is_ascii_alphanumeric()
}

fn object<'a>(doc: &'a Map<String, Value>, field: &str, max: usize) -> Result<&'a Map<String, Value>, Invalid> {
    let map = doc.get(field).and_then(Value::as_object).ok_or_else(|| invalid(field, "Debe ser un objeto"))?;
    if map.len() > max {
        return Err(invalid(field, format!("Tiene más de {max} elementos")));
    }
    for key in map.keys() {
        if !is_id(key) {
            return Err(invalid(format!("{field}.{key}"), "Identificador no válido"));
        }
    }
    Ok(map)
}

fn whole(n: f64, field: &str, min: u64, max: u64) -> Result<u64, Invalid> {
    if n.fract() != 0.0 || n < min as f64 || n > max as f64 {
        return Err(invalid(field, format!("Debe ser un entero de {min} a {max}")));
    }
    Ok(n as u64)
}

fn rect(item: &Map<String, Value>, field: &str) -> Result<(), Invalid> {
    for k in ["x", "y", "w", "h"] {
        if !item.get(k).and_then(Value::as_f64).is_some_and(f64::is_finite) {
            return Err(invalid(format!("{field}.{k}"), "Debe ser un número"));
        }
    }
    Ok(())
}

fn same_id(item: &Map<String, Value>, key: &str, field: &str) -> Result<(), Invalid> {
    if item.get("id").and_then(Value::as_str) != Some(key) {
        return Err(invalid(format!("{field}.id"), "Debe ser igual a su clave"));
    }
    Ok(())
}

fn query(key: &str, raw: &Value) -> Result<BoardQuery, Invalid> {
    let field = format!("queries.{key}");
    let q: RawQuery = serde_json::from_value(raw.clone()).map_err(|e| invalid(&field, format!("Consulta no válida: {e}")))?;
    if q.legacy.is_some() {
        return Err(invalid(&field, "La consulta guarda una operación antigua; ábrela en Trama para actualizarla"));
    }
    if !is_id(&q.connection_id) {
        return Err(invalid(format!("{field}.connectionId"), "Identificador no válido"));
    }
    let every = whole(q.refresh.every_seconds, &format!("{field}.refresh.everySeconds"), MIN_INTERVAL_S, MAX_INTERVAL_S)?;
    let timeout = match q.refresh.timeout_seconds {
        Some(t) => whole(t, &format!("{field}.refresh.timeoutSeconds"), MIN_TIMEOUT_S, MAX_TIMEOUT_S)?,
        None => DEFAULT_TIMEOUT_S,
    };
    for p in &q.parameters {
        let fits = matches!((p.kind.as_str(), &p.value), (_, None) | ("string", Some(Value::String(_))) | ("boolean", Some(Value::Bool(_))) | ("number", Some(Value::Number(_))));
        if !fits {
            return Err(invalid(format!("{field}.parameters.{}", p.name), "El valor no es del tipo declarado"));
        }
    }
    let query = Query { connection_id: q.connection_id, kind: q.kind, statement: q.statement, path: q.path, rows: q.rows, paging: q.paging, parameters: q.parameters, title: q.title, scope: None };
    let (body, values) = query.body();
    let op = dashboard_core::operations::parse_query(&body).map_err(|e| invalid(&field, e.message))?;
    dashboard_core::operations::resolve_values(&op, &values).map_err(|e| invalid(&field, e.message))?;
    Ok(BoardQuery { query, every_seconds: every, timeout_seconds: timeout, paused: q.paused })
}

/// A filter node's spec: a list of at most MAX_CONDITIONS conditions and a text, both optional. The conditions only
/// narrow rows in the viewer's browser, so their fields are left to the viewer to read.
fn filter(spec: &Map<String, Value>, field: &str) -> Result<(), Invalid> {
    if let Some(k) = spec.keys().find(|k| !matches!(k.as_str(), "conditions" | "text")) {
        return Err(invalid(format!("{field}.spec.{k}"), "Campo desconocido"));
    }
    match spec.get("conditions") {
        None => {}
        Some(Value::Array(list)) if list.len() <= MAX_CONDITIONS && list.iter().all(Value::is_object) => {}
        Some(_) => return Err(invalid(format!("{field}.spec.conditions"), format!("Debe ser una lista de hasta {MAX_CONDITIONS} condiciones"))),
    }
    if spec.get("text").is_some_and(|t| !t.is_string()) {
        return Err(invalid(format!("{field}.spec.text"), "Debe ser texto"));
    }
    Ok(())
}

/// A prep node's name (`src/board/prep.ts`): a lower case letter, then up to 62 lower case letters, digits or `_`.
fn prep_name(name: &str) -> bool {
    let b = name.as_bytes();
    (1..=63).contains(&b.len()) && b[0].is_ascii_lowercase() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

/// A source, step or table node: a data node the viewer does not draw and the server does not run. Only its
/// name is checked, unique among the board's prep nodes.
fn prep(spec: &Map<String, Value>, field: &str, names: &mut BTreeSet<String>) -> Result<(), Invalid> {
    let name = spec.get("name").and_then(Value::as_str).filter(|n| prep_name(n)).ok_or_else(|| invalid(format!("{field}.spec.name"), "Debe ser un nombre de minúsculas, dígitos y _"))?;
    if !names.insert(name.to_string()) {
        return Err(invalid(format!("{field}.spec.name"), "Otro nodo de preparación tiene este nombre"));
    }
    Ok(())
}

/// Upper bound of a map's data layers (`src/board/kinds/map.info.ts`).
pub const MAX_LAYERS: usize = 12;

/// A map's `layers`: at most MAX_LAYERS objects, each naming its own source node. The rest of a layer is
/// drawing settings the viewer reads.
fn map_layers(spec: &Value, field: &str) -> Result<(), Invalid> {
    let Some(raw) = spec.get("layers") else { return Ok(()) };
    let bad = || invalid(format!("{field}.view.spec.layers"), format!("Debe ser una lista de hasta {MAX_LAYERS} capas, cada una con su propio nodo de origen"));
    let list = raw.as_array().filter(|l| l.len() <= MAX_LAYERS).ok_or_else(bad)?;
    let mut seen = BTreeSet::new();
    for l in list {
        let source = str_at(l, &["source"]).filter(|s| is_id(s)).ok_or_else(bad)?;
        if !l.is_object() || !seen.insert(source) {
            return Err(bad());
        }
    }
    Ok(())
}

/// `asset:<name>` references in a note's text. Text that only looks like one still counts.
fn note_assets(text: &str, out: &mut BTreeSet<String>) {
    for (i, _) in text.match_indices("asset:") {
        let rest = &text[i + 6..];
        let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || c == '.')).unwrap_or(rest.len());
        let name = rest[..end].trim_end_matches('.');
        if assets::valid_name(name) {
            out.insert(name.to_string());
        }
    }
}

/// Top-level fields, format, id, title and dates; returns the id and the title.
fn header(doc: &Map<String, Value>) -> Result<(&str, &str), Invalid> {
    if let Some(k) = doc.keys().find(|k| !TOP.contains(&k.as_str())) {
        return Err(invalid(k.as_str(), "Campo desconocido"));
    }
    if doc.get("format").and_then(Value::as_str) != Some(FORMAT) || doc.get("version").and_then(Value::as_u64) != Some(VERSION) {
        return Err(invalid("format", format!("Debe ser una pizarra {FORMAT} v{VERSION}")));
    }
    let id = doc.get("id").and_then(Value::as_str).filter(|s| is_id(s)).ok_or_else(|| invalid("id", "Identificador no válido"))?;
    let title = doc.get("title").and_then(Value::as_str).ok_or_else(|| invalid("title", "Debe ser texto"))?;
    if title.chars().count() > MAX_TITLE {
        return Err(invalid("title", format!("Tiene más de {MAX_TITLE} caracteres")));
    }
    for k in ["createdAt", "updatedAt"] {
        if !doc.get(k).is_some_and(Value::is_string) {
            return Err(invalid(k, "Debe ser una fecha ISO-8601"));
        }
    }
    Ok((id, title))
}

pub fn check(doc: &Value) -> Result<Board, Invalid> {
    let doc = doc.as_object().ok_or_else(|| invalid("", "El documento debe ser un objeto"))?;
    let (id, title) = header(doc)?;
    let nodes = object(doc, "nodes", MAX_NODES)?;
    let edges = object(doc, "edges", MAX_EDGES)?;
    let frames = object(doc, "frames", MAX_FRAMES)?;
    let raw_queries = object(doc, "queries", MAX_QUERIES)?;

    let mut queries = BTreeMap::new();
    for (key, raw) in raw_queries {
        queries.insert(key.clone(), query(key, raw)?);
    }
    let mut used = BTreeSet::new();
    let mut found = BTreeSet::new();
    let mut has_map = false;
    let mut prep_names = BTreeSet::new();
    for (key, raw) in nodes {
        let field = format!("nodes.{key}");
        let n = raw.as_object().ok_or_else(|| invalid(&field, "Debe ser un objeto"))?;
        same_id(n, key, &field)?;
        rect(n, &field)?;
        if !n.get("z").and_then(Value::as_f64).is_some_and(f64::is_finite) {
            return Err(invalid(format!("{field}.z"), "Debe ser un número"));
        }
        let kind = n.get("kind").and_then(Value::as_str).ok_or_else(|| invalid(format!("{field}.kind"), "Debe ser texto"))?;
        let spec = n.get("spec").and_then(Value::as_object).ok_or_else(|| invalid(format!("{field}.spec"), "Debe ser un objeto"))?;
        match kind {
            "query" => {
                let q = n.get("queryId").and_then(Value::as_str).ok_or_else(|| invalid(format!("{field}.queryId"), "Falta la consulta"))?;
                if !queries.contains_key(q) {
                    return Err(invalid(format!("{field}.queryId"), "La consulta no existe en la pizarra"));
                }
                used.insert(q.to_string());
            }
            "live" => {
                let view = n.get("view").and_then(Value::as_object).ok_or_else(|| invalid(format!("{field}.view"), "Falta la vista"))?;
                let vk = view.get("kind").and_then(Value::as_str).ok_or_else(|| invalid(format!("{field}.view.kind"), "Debe ser texto"))?;
                if !view.get("spec").is_some_and(Value::is_object) {
                    return Err(invalid(format!("{field}.view.spec"), "Debe ser un objeto"));
                }
                has_map |= vk == "map";
                if vk == "map" {
                    map_layers(&view["spec"], &field)?;
                }
            }
            "filter" => filter(spec, &field)?,
            "source" | "step" | "table" => prep(spec, &field, &mut prep_names)?,
            "note" => {
                if let Some(text) = spec.get("text").and_then(Value::as_str) {
                    note_assets(text, &mut found);
                }
            }
            _ => {}
        }
    }
    for (key, raw) in edges {
        let field = format!("edges.{key}");
        let e = raw.as_object().ok_or_else(|| invalid(&field, "Debe ser un objeto"))?;
        same_id(e, key, &field)?;
        for end in ["from", "to"] {
            if !e.get(end).and_then(Value::as_str).is_some_and(|n| nodes.contains_key(n)) {
                return Err(invalid(format!("{field}.{end}"), "El nodo no existe en la pizarra"));
            }
        }
    }
    for (key, raw) in frames {
        let field = format!("frames.{key}");
        let f = raw.as_object().ok_or_else(|| invalid(&field, "Debe ser un objeto"))?;
        same_id(f, key, &field)?;
        rect(f, &field)?;
        if !f.get("title").is_some_and(Value::is_string) {
            return Err(invalid(format!("{field}.title"), "Debe ser texto"));
        }
    }
    if let Some(unused) = queries.keys().find(|k| !used.contains(*k)) {
        return Err(invalid(format!("queries.{unused}"), "Ningún nodo de consulta la usa"));
    }
    let connection_ids = queries.values().map(|q| q.query.connection_id.clone()).collect();
    let lookups = lookups(nodes, edges, &queries);
    Ok(Board { id: id.to_string(), title: title.to_string(), queries, connection_ids, assets: found, has_map, lookups })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn board() -> Value {
        json!({
            "format": "miot-board", "version": 5, "id": "b_1", "title": "Planta",
            "createdAt": "2026-11-29T10:00:00Z", "updatedAt": "2026-11-29T10:00:00Z",
            "nodes": {
                "n_q": { "id": "n_q", "kind": "query", "x": 0, "y": 0, "w": 280, "h": 56, "z": 1, "spec": {}, "queryId": "q_1" },
                "n_v": { "id": "n_v", "kind": "live", "x": 400, "y": 0, "w": 300, "h": 200, "z": 2, "spec": {}, "view": { "kind": "map", "spec": {} } },
                "n_t": { "id": "n_t", "kind": "note", "x": 0, "y": 300, "w": 200, "h": 100, "z": 3, "spec": { "text": "![x](asset:0123456789abcdef0123456789abcdef.png)" } }
            },
            "edges": { "e_1": { "id": "e_1", "from": "n_q", "to": "n_v" } },
            "frames": {},
            "queries": { "q_1": { "connectionId": "c-1", "kind": "SQL", "statement": "select $1::int as v", "parameters": [{ "name": "p", "type": "number", "value": 2 }], "refresh": { "everySeconds": 30, "timeoutSeconds": 10 } } }
        })
    }

    #[test]
    fn extracts_queries_connections_assets_and_maps() {
        let b = check(&board()).unwrap();
        assert_eq!(b.title, "Planta");
        assert_eq!(b.connection_ids.iter().collect::<Vec<_>>(), ["c-1"]);
        assert_eq!(b.assets.iter().collect::<Vec<_>>(), ["0123456789abcdef0123456789abcdef.png"]);
        assert!(b.has_map);
        let q = &b.queries["q_1"];
        assert_eq!((q.every_seconds, q.timeout_seconds, q.paused), (30, 10, false));
    }

    #[test]
    fn keeps_map_lookups_whose_query_declares_the_parameter() {
        let mut doc = board();
        doc["nodes"]["n_v"]["view"]["spec"] = json!({ "key": "unidad", "detail": { "lookup": { "query": "q_1", "parameter": "p" } } });
        let b = check(&doc).unwrap();
        assert_eq!(b.lookups["n_v"], Lookup { source: "q_1".into(), key: "unidad".into(), query: "q_1".into(), parameter: "p".into() });
        doc["nodes"]["n_v"]["view"]["spec"]["detail"]["lookup"]["parameter"] = json!("otro");
        assert!(check(&doc).unwrap().lookups.is_empty());
        doc["nodes"]["n_v"]["view"]["spec"]["detail"]["lookup"] = json!({ "query": "q_1", "parameter": "p" });
        doc["edges"] = json!({});
        assert!(check(&doc).unwrap().lookups.is_empty(), "a map without a query shows no keys to look up");
    }

    #[test]
    fn keeps_lookups_of_maps_fed_through_filters() {
        let mut doc = board();
        doc["nodes"]["n_v"]["view"]["spec"] = json!({ "key": "unidad", "detail": { "lookup": { "query": "q_1", "parameter": "p" } } });
        doc["nodes"]["n_f"] = json!({ "id": "n_f", "kind": "filter", "x": 200, "y": 0, "w": 380, "h": 96, "z": 4, "spec": { "conditions": [{ "op": "contains", "column": "unidad", "value": "" }], "text": "" } });
        doc["nodes"]["n_g"] = json!({ "id": "n_g", "kind": "filter", "x": 300, "y": 0, "w": 380, "h": 96, "z": 5, "spec": {} });
        doc["edges"] = json!({
            "e_1": { "id": "e_1", "from": "n_f", "to": "n_q" },
            "e_2": { "id": "e_2", "from": "n_f", "to": "n_g" },
            "e_3": { "id": "e_3", "from": "n_v", "to": "n_g" }
        });
        let b = check(&doc).unwrap();
        assert_eq!(b.lookups["n_v"].source, "q_1");
        doc["edges"]["e_2"] = json!({ "id": "e_2", "from": "n_g", "to": "n_f" });
        assert!(check(&doc).unwrap().lookups.is_empty(), "a filter does not feed the filter it points from");
    }

    #[test]
    fn looks_up_through_a_map_s_first_input_and_not_its_layers() {
        let mut doc = board();
        doc["queries"]["q_1"]["parameters"] = json!([{ "name": "p", "type": "number", "value": 2 }, { "name": "unidad", "type": "string" }]);
        doc["queries"]["q_g"] = json!({ "connectionId": "c", "kind": "SQL", "statement": "select 2", "parameters": [], "refresh": { "everySeconds": 600 } });
        doc["nodes"]["n_g"] = json!({ "id": "n_g", "kind": "query", "x": 0, "y": 300, "w": 280, "h": 56, "z": 1, "spec": {}, "queryId": "q_g" });
        doc["nodes"]["n_v"]["view"]["spec"] = json!({ "key": "unidad", "detail": { "lookup": { "query": "q_1", "parameter": "unidad" } }, "layers": [{ "source": "n_g", "name": "Geocercas" }] });
        let geo = json!({ "id": "e_0", "from": "n_g", "to": "n_v" });
        let q = doc["edges"]["e_1"].clone();
        doc["edges"] = json!({ "e_0": geo, "e_1": q });
        assert_eq!(check(&doc).unwrap().lookups["n_v"].source, "q_1", "the layer's edge comes first and is skipped");
        doc["nodes"]["n_v"]["view"]["spec"]["layers"] = json!([]);
        assert_eq!(check(&doc).unwrap().lookups["n_v"].source, "q_g", "without configs the first edge is the map's own input");
        doc["edges"] = json!({ "e_1": doc["edges"]["e_1"].clone(), "e_0": doc["edges"]["e_0"].clone() });
        assert_eq!(check(&doc).unwrap().lookups["n_v"].source, "q_1");
        let refused = |layers: Value| {
            let mut d = doc.clone();
            d["nodes"]["n_v"]["view"]["spec"]["layers"] = layers;
            check(&d).err().map(|e| e.field)
        };
        assert_eq!(refused(json!([{ "source": "n_g" }, { "source": "n_g" }])).as_deref(), Some("nodes.n_v.view.spec.layers"));
        assert_eq!(refused(json!({ "source": "n_g" })).as_deref(), Some("nodes.n_v.view.spec.layers"));
        assert_eq!(refused(json!([{ "name": "x" }])).as_deref(), Some("nodes.n_v.view.spec.layers"));
        assert!(refused(json!((0..13).map(|i| json!({ "source": format!("n_{i}") })).collect::<Vec<_>>())).is_some());
    }

    #[test]
    fn keeps_query_paging() {
        let mut doc = board();
        doc["queries"]["q_1"] = json!({ "connectionId": "modulariot", "kind": "HTTP_GET", "path": "places/items", "paging": { "page": "page", "size": "size", "pageSize": 500 }, "parameters": [], "refresh": { "everySeconds": 600 } });
        let b = check(&doc).unwrap();
        assert_eq!(b.queries["q_1"].query.paging.as_ref().map(|p| p.page_size), Some(500));
        assert_eq!(b.queries["q_1"].query.body().0["paging"]["pageSize"], json!(500));
        doc["queries"]["q_1"]["paging"]["pageSize"] = json!(0);
        assert_eq!(check(&doc).err().map(|e| e.field).as_deref(), Some("queries.q_1"));
    }

    #[test]
    fn refuses_filter_specs_of_another_shape() {
        let refused = |spec: Value| {
            let mut doc = board();
            doc["nodes"]["n_f"] = json!({ "id": "n_f", "kind": "filter", "x": 0, "y": 0, "w": 380, "h": 96, "z": 4, "spec": spec });
            check(&doc).err().map(|e| e.field)
        };
        assert_eq!(refused(json!({ "conditions": [], "text": "" })), None);
        assert_eq!(refused(json!({ "conditions": "x" })), Some("nodes.n_f.spec.conditions".into()));
        assert_eq!(refused(json!({ "conditions": vec![json!({}); 13] })), Some("nodes.n_f.spec.conditions".into()));
        assert_eq!(refused(json!({ "text": 3 })), Some("nodes.n_f.spec.text".into()));
        assert_eq!(refused(json!({ "query": "select 1" })), Some("nodes.n_f.spec.query".into()));
    }

    #[test]
    fn keeps_prep_nodes_with_unique_names_out_of_what_the_server_runs() {
        let mut doc = board();
        let node = |id: &str, kind: &str, name: &str| json!({ "id": id, "kind": kind, "x": 0, "y": 600, "w": 300, "h": 104, "z": 9, "spec": { "name": name, "title": "T", "expanded": false } });
        doc["nodes"]["n_s"] = node("n_s", "source", "viajes_tms");
        doc["nodes"]["n_p"] = node("n_p", "step", "viajes_limpios");
        doc["nodes"]["n_b"] = node("n_b", "table", "viajes");
        doc["edges"]["e_2"] = json!({ "id": "e_2", "from": "n_q", "to": "n_s" });
        doc["edges"]["e_3"] = json!({ "id": "e_3", "from": "n_s", "to": "n_p" });
        let b = check(&doc).unwrap();
        assert_eq!(b.queries.keys().collect::<Vec<_>>(), ["q_1"]);
        assert!(b.lookups.is_empty());
        let refused = |id: &str, name: Value| {
            let mut d = doc.clone();
            d["nodes"][id]["spec"]["name"] = name;
            check(&d).err().map(|e| e.field)
        };
        assert_eq!(refused("n_p", json!("Viajes")).as_deref(), Some("nodes.n_p.spec.name"));
        assert_eq!(refused("n_p", json!(3)).as_deref(), Some("nodes.n_p.spec.name"));
        assert_eq!(refused("n_b", json!("a".repeat(64))).as_deref(), Some("nodes.n_b.spec.name"));
        assert!(refused("n_b", json!("viajes_tms")).is_some_and(|f| f.ends_with(".spec.name")), "names are unique among prep nodes");
    }

    #[test]
    fn refuses_broken_documents() {
        let refused = |edit: &dyn Fn(&mut Value)| {
            let mut doc = board();
            edit(&mut doc);
            check(&doc).unwrap_err().field
        };
        assert_eq!(refused(&|d| d["version"] = json!(4)), "format");
        assert_eq!(refused(&|d| d["extra"] = json!(1)), "extra");
        assert_eq!(refused(&|d| d["nodes"]["n_q"]["queryId"] = json!("q_x")), "nodes.n_q.queryId");
        assert_eq!(refused(&|d| d["edges"]["e_1"]["to"] = json!("n_x")), "edges.e_1.to");
        assert_eq!(refused(&|d| d["queries"]["q_1"]["refresh"]["everySeconds"] = json!(1)), "queries.q_1.refresh.everySeconds");
        assert_eq!(refused(&|d| d["queries"]["q_1"]["refresh"]["timeoutSeconds"] = json!(500)), "queries.q_1.refresh.timeoutSeconds");
        assert_eq!(refused(&|d| d["queries"]["q_1"]["legacy"] = json!({ "operationId": "o" })), "queries.q_1");
        assert_eq!(refused(&|d| d["queries"]["q_1"]["statement"] = json!("")), "queries.q_1");
        assert_eq!(refused(&|d| d["queries"]["q_1"]["parameters"][0]["value"] = json!("dos")), "queries.q_1.parameters.p");
        assert_eq!(refused(&|d| d["queries"]["q_1"]["unknown"] = json!(true)), "queries.q_1");
        assert_eq!(refused(&|d| d["queries"]["q_2"] = d["queries"]["q_1"].clone()), "queries.q_2");
        assert_eq!(refused(&|d| d["nodes"]["n_q"]["x"] = json!("0")), "nodes.n_q.x");
        assert_eq!(refused(&|d| d["nodes"]["../x"] = json!({})), "nodes.../x");
    }
}
