use super::*;
use crate::types::Quality;
use serde_json::json;

fn recipe(nodes: Value) -> Recipe {
    serde_json::from_value(json!({ "version": 1, "board": "b_one", "nodes": nodes, "queries": { "q1": { "connectionId": "c1", "text": "select 1", "parameters": [] } } })).unwrap()
}

fn source(id: &str, name: &str) -> Value {
    json!({ "id": id, "kind": "source", "name": name, "inputs": [], "spec": { "name": name, "title": "", "origin": { "type": "file" } } })
}

fn step(id: &str, name: &str, inputs: &[&str], extra: Value) -> Value {
    let mut spec = json!({ "name": name, "title": "", "technique": "clean", "says": "", "language": "sql", "code": "select 1" });
    spec.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
    json!({ "id": id, "kind": "step", "name": name, "inputs": inputs, "spec": spec })
}

fn table(id: &str, name: &str, inputs: &[&str]) -> Value {
    json!({ "id": id, "kind": "table", "name": name, "inputs": inputs, "spec": { "name": name, "description": "d" } })
}

fn codes(r: &Recipe, published: &[Manifest]) -> Vec<String> {
    r.problems(published).into_iter().map(|e| e.code).collect()
}

fn manifest(name: &str, board: &str) -> Manifest {
    Manifest {
        name: name.into(),
        title: None,
        description: String::new(),
        board: board.into(),
        node: "n9".into(),
        columns: vec![],
        rows: 0,
        bytes: 0,
        quality: Quality::Complete,
        recipe: String::new(),
        published_at: String::new(),
        checks: vec![],
    }
}

#[test]
fn a_valid_recipe_has_no_problems_and_orders_inputs_first() {
    let r = recipe(json!([table("n9", "viajes", &["n5"]), step("n5", "limpios", &["n1"], json!({})), source("n1", "viajes_tms")]));
    assert!(codes(&r, &[]).is_empty());
    let order: Vec<&str> = r.order().unwrap().into_iter().map(|i| r.nodes[i].id.as_str()).collect();
    assert_eq!(order, ["n1", "n5", "n9"]);
}

#[test]
fn every_rule_has_its_code() {
    let cases: Vec<(Value, &str)> = vec![
        (json!([source("n1", "Viajes")]), "bad_name"),
        (json!([source("n1", "a"), source("n2", "a")]), "duplicate_name"),
        (json!([source("n0", "s"), step("n1", "a", &["n0", "n2"], json!({})), step("n2", "b", &["n1"], json!({}))]), "cycle"),
        (json!([source("n1", "a"), json!({ "id": "n2", "kind": "source", "name": "b", "inputs": ["n1"], "spec": { "name": "b", "origin": { "type": "file" } } })]), "source_has_input"),
        (json!([step("n1", "a", &[], json!({}))]), "step_needs_input"),
        (json!([source("n1", "a"), source("n2", "b"), table("n3", "t", &["n1", "n2"])]), "table_one_input"),
        (json!([source("n1", "a"), table("n2", "t", &["n1"]), table("n3", "u", &["n2"])]), "table_one_input"),
        (json!([source("n1", "a"), table("n2", "taken", &["n1"])]), "table_name_taken"),
        (json!([source("n1", "a"), step("n2", "b", &["n1"], json!({ "main": "zzz" }))]), "unknown_main"),
        (json!([source("n1", "a"), source("n2", "c"), step("n3", "b", &["n1", "n2"], json!({ "key": ["id"] }))]), "unknown_main"),
        (json!([json!({ "id": "n1", "kind": "source", "name": "a", "inputs": [], "spec": { "name": "a", "origin": { "type": "query" } } })]), "source_needs_query"),
        (json!([step("n1", "a", &["n404"], json!({}))]), "unknown_input"),
    ];
    let published = [manifest("taken", "b_other")];
    for (nodes, code) in cases {
        let r = recipe(nodes.clone());
        assert!(codes(&r, &published).contains(&code.to_string()), "{code}: {:?} for {nodes}", codes(&r, &published));
    }
}

#[test]
fn a_table_name_published_by_the_same_board_is_not_taken() {
    let r = recipe(json!([source("n1", "a"), table("n2", "mine", &["n1"])]));
    assert!(codes(&r, &[manifest("mine", "b_one")]).is_empty());
}

#[test]
fn a_table_of_a_deleted_board_is_free_when_the_project_keeps_boards() {
    let project = std::env::temp_dir().join(format!("trama-prep-claimed-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&project);
    let layout = crate::layout::Layout::new(&project);
    for m in [manifest("ventas", "b_deleted"), manifest("stock", "b_kept")] {
        crate::layout::write_json(&layout.table(&m.name).join("manifiesto.json"), &m).unwrap();
    }
    let r = recipe(json!([source("n1", "a"), table("n2", "ventas", &["n1"]), table("n3", "stock", &["n1"])]));
    let taken = || r.problems(&crate::prep::claimed(&layout)).into_iter().map(|e| (e.code, e.node.unwrap_or_default())).collect::<Vec<_>>();
    let pair = |node: &str| ("table_name_taken".to_string(), node.to_string());
    assert_eq!(taken(), [pair("n2"), pair("n3")], "a folder without pizarras/ keeps every table");
    std::fs::create_dir_all(layout.boards()).unwrap();
    std::fs::write(layout.boards().join("b_kept.trama"), "{}").unwrap();
    assert_eq!(taken(), [pair("n3")]);
    std::fs::remove_dir_all(&project).unwrap();
}

#[test]
fn a_query_source_with_its_query_is_valid() {
    let r = recipe(json!([json!({ "id": "n1", "kind": "source", "name": "a", "inputs": [], "spec": { "name": "a", "origin": { "type": "query", "queryId": "q1" } } })]));
    assert!(codes(&r, &[]).is_empty());
}

#[test]
fn python_steps_pass_validation() {
    let r = recipe(json!([source("n1", "a"), step("n2", "b", &["n1"], json!({ "language": "python", "technique": "program", "code": "print(1)" }))]));
    assert!(codes(&r, &[]).is_empty());
}

#[test]
fn unknown_spec_fields_are_refused() {
    let v = json!({ "version": 1, "board": "b", "nodes": [{ "id": "n1", "kind": "source", "name": "a", "inputs": [], "spec": { "name": "a", "origin": { "type": "file" }, "colour": 1 } }] });
    assert!(serde_json::from_value::<Recipe>(v).is_err());
}

#[test]
fn fingerprints_change_with_the_spec_the_load_and_the_inputs() {
    let base = recipe(json!([source("n1", "a"), step("n2", "b", &["n1"], json!({})), table("n3", "t", &["n2"])]));
    let loads = HashMap::from([("n1".to_string(), "20261213T170511Z".to_string())]);
    let fp = base.fingerprints(&loads);
    assert_eq!(fp, base.fingerprints(&loads));

    let titled = recipe(json!([source("n1", "a"), step("n2", "b", &["n1"], json!({ "title": "New title", "says": "x" })), table("n3", "t", &["n2"])]));
    assert_eq!(titled.fingerprints(&loads), fp, "title and says do not change a result");

    let coded = recipe(json!([source("n1", "a"), step("n2", "b", &["n1"], json!({ "code": "select 2" })), table("n3", "t", &["n2"])]));
    let fc = coded.fingerprints(&loads);
    assert_eq!(fc["n1"], fp["n1"]);
    assert_ne!(fc["n2"], fp["n2"]);
    assert_ne!(fc["n3"], fp["n3"], "a changed input changes its descendants");

    let reloaded = base.fingerprints(&HashMap::from([("n1".to_string(), "20261214T000000Z".to_string())]));
    assert!(reloaded.iter().all(|(k, v)| fp[k] != *v));
}
