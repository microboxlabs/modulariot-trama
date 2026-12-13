//! Shared helpers: the engine installed through the crate's own capability code
//! into `target/prep-test-cache`, throwaway projects, recipes and runs.
#![allow(dead_code)]

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use trama_prep::{Approvals, Capabilities, NoQueries, OnState, Prep, PrepState, QuerySource, Recipe, RunOptions};

pub fn cache() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/prep-test-cache")
}

/// Engine tests run when `TRAMA_TEST_PREP_ENGINE=1`; the first one downloads the pinned engine.
pub fn live() -> bool {
    let on = std::env::var("TRAMA_TEST_PREP_ENGINE").as_deref() == Ok("1");
    if !on {
        eprintln!("skipped: set TRAMA_TEST_PREP_ENGINE=1 to run the engine tests");
    }
    on
}

static INSTALL: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();

pub async fn capabilities() -> Arc<Capabilities> {
    let caps = Arc::new(Capabilities::new(cache().join("capacidades")));
    let c = caps.clone();
    INSTALL
        .get_or_init(|| async move {
            c.install("engine", |_| {}).await.expect("the engine installs");
        })
        .await;
    caps
}

/// A state callback that ignores every state.
pub fn quiet() -> OnState {
    Arc::new(|_| {})
}

pub async fn prep() -> Prep {
    prep_with(Arc::new(NoQueries)).await
}

pub async fn prep_with(queries: Arc<dyn QuerySource>) -> Prep {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    Prep::new(capabilities().await, queries, Arc::new(Approvals::new(cache().join("aprobaciones").join(format!("{}-{n}.json", std::process::id())))))
}

/// An empty project folder unique to the test.
pub fn project(name: &str) -> PathBuf {
    let dir = cache().join("projects").join(format!("{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("trabajo")).unwrap();
    dir
}

pub fn write(project: &Path, rel: &str, text: &str) -> PathBuf {
    let p = project.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, text).unwrap();
    p
}

pub fn recipe(nodes: Vec<Value>) -> Recipe {
    recipe_with(nodes, json!({}))
}

pub fn recipe_with(nodes: Vec<Value>, queries: Value) -> Recipe {
    serde_json::from_value(json!({ "version": 1, "board": "b_test", "nodes": nodes, "queries": queries })).unwrap()
}

pub fn file_source(id: &str, name: &str) -> Value {
    json!({ "id": id, "kind": "source", "name": name, "inputs": [], "spec": { "name": name, "title": name, "origin": { "type": "file" } } })
}

pub fn file_source_with(id: &str, name: &str, origin: Value) -> Value {
    json!({ "id": id, "kind": "source", "name": name, "inputs": [], "spec": { "name": name, "title": name, "origin": origin } })
}

pub fn step(id: &str, name: &str, inputs: &[&str], code: &str, extra: Value) -> Value {
    let mut spec = json!({ "name": name, "title": name, "technique": "clean", "says": "", "language": "sql", "code": code });
    spec.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
    json!({ "id": id, "kind": "step", "name": name, "inputs": inputs, "spec": spec })
}

pub fn table(id: &str, name: &str, input: &str, extra: Value) -> Value {
    let mut spec = json!({ "name": name, "description": format!("Table {name}") });
    spec.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
    json!({ "id": id, "kind": "table", "name": name, "inputs": [input], "spec": spec })
}

/// Collects every state a run reports.
pub fn recorder() -> (OnState, Arc<Mutex<Vec<PrepState>>>) {
    let seen = Arc::new(Mutex::new(vec![]));
    let s = seen.clone();
    (Arc::new(move |st: &PrepState| s.lock().unwrap().push(st.clone())), seen)
}

pub async fn run(prep: &Prep, project: &Path, recipe: &Recipe, options: RunOptions) -> PrepState {
    let (on, _) = recorder();
    prep.run(project, recipe.clone(), options, on).unwrap().wait().await.unwrap()
}

pub async fn run_all(prep: &Prep, project: &Path, recipe: &Recipe) -> PrepState {
    run(prep, project, recipe, RunOptions::default()).await
}

/// `n` rows: id, a code with leading zeros, an amount, a day and a group.
pub fn trips_csv(n: usize) -> String {
    let mut s = String::from("trip_id,code,amount,day,fleet\n");
    for i in 0..n {
        s.push_str(&format!("{i},{:05},{}.5,2026-01-{:02},F{}\n", i % 1000, i % 97, i % 28 + 1, i % 3));
    }
    s
}
