//! A recipe of the catalog against the simulators of `mocks/run.sh`, bound by connection
//! type to the connections of `examples/simuladores.toml`. Runs only with TRAMA_TEST_MOCKS=1.
//! The recipe is TRAMA_TEST_RECIPE, or the first one whose systems are all simulated or
//! FILE. A FILE role reads `recetas/<id>/pruebas/<role>.csv` when present, otherwise its
//! source's example rows.

mod support;

use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use trama_island::config::RecipeConfig;
use trama_island::{state_path, verify, Config, Island};

const BY_TYPE: &[(&str, &str)] = &[("SAP_ODATA", "sap"), ("SALESFORCE", "salesforce"), ("ODOO", "odoo")];

fn env(name: &str) -> Option<String> {
    match name {
        "SAP_PASSWORD" | "SALESFORCE_SECRET" | "ODOO_API_KEY" => Some("demo-secret".into()),
        "MIOT_TOKEN" => Some("demo-m2m".into()),
        _ => None,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_recipe_runs_and_verifies_against_the_simulators() {
    if std::env::var("TRAMA_TEST_MOCKS").as_deref() != Ok("1") {
        eprintln!("skipped: start mocks/run.sh and set TRAMA_TEST_MOCKS=1");
        return;
    }
    let engine = support::duckdb().expect("TRAMA_TEST_MOCKS=1 needs the DuckDB CLI");
    let simulated = |p: &&trama_recipes::Package| {
        let systems = &p.manifest().systems;
        systems.iter().any(|s| s.kind != "FILE") && systems.iter().all(|s| s.kind == "FILE" || BY_TYPE.iter().any(|(t, _)| *t == s.kind))
    };
    let package = match std::env::var("TRAMA_TEST_RECIPE") {
        Ok(id) => trama_recipes::package(&id).unwrap_or_else(|| panic!("recipe {id} is not in the catalog")),
        Err(_) => trama_recipes::catalog().iter().find(simulated).expect("no recipe of the catalog reads only simulated systems"),
    };
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut config = Config::load(&crate_dir.join("examples/simuladores.toml")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    config.project = dir.path().join("proyecto");
    config.duckdb = Some(engine);
    let tests = crate_dir.join("../../../recetas").join(package.folder()).join("pruebas");
    let mut connections = BTreeMap::new();
    let mut files = BTreeMap::new();
    for s in &package.manifest().systems {
        if s.kind == "FILE" {
            let file = tests.join(format!("{}.csv", s.role));
            if file.is_file() {
                files.insert(s.role.clone(), file);
            }
        } else {
            let (_, name) = BY_TYPE.iter().find(|(t, _)| *t == s.kind).unwrap_or_else(|| panic!("no simulator for {}", s.kind));
            connections.insert(s.role.clone(), name.to_string());
        }
    }
    config.recipes = vec![RecipeConfig { id: package.id().into(), path: None, connections, parameters: Default::default(), files }];
    let island = Island::new(config, &env).unwrap();

    let report = island.run().await;
    assert_eq!(report.status, "ok", "{report:#?}");
    let checks = island.checks().await;
    assert!(checks.iter().all(|c| c.ok), "\n{}", verify::table(&checks));

    let listed: Value = serde_json::from_str(&reqwest::get("http://127.0.0.1:18084/_events").await.unwrap().text().await.unwrap()).unwrap();
    let mut received = vec![];
    event_keys(&listed, &mut received);
    let state: Value = serde_json::from_str(&std::fs::read_to_string(state_path(&island.config.project)).unwrap()).unwrap();
    for f in state["open"].as_object().unwrap().values() {
        let key = format!("{}/{}/{}/{}/abierto", f["recipe"].as_str().unwrap(), f["control"].as_str().unwrap(), f["key"].as_str().unwrap(), f["openedAt"].as_str().unwrap());
        assert!(received.contains(&key), "the events simulator did not get {key}");
    }
}

fn event_keys(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Array(items) => items.iter().for_each(|i| event_keys(i, out)),
        Value::Object(m) => {
            for (k, v) in m {
                match (k.as_str(), v) {
                    ("eventKey", Value::String(s)) => out.push(s.clone()),
                    _ => event_keys(v, out),
                }
            }
        }
        _ => {}
    }
}
