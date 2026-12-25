//! Runners against the server in process. The test plays the runner over HTTP.

mod common;

use common::*;
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Duration;

const PG: &str = r#"[{ "id": "c-pg", "type": "POSTGRESQL" }]"#;

/// A board with one query on `c-pg` per statement, `q_1`, `q_2`…, none uploaded.
fn queries(statements: &[&str], timeout_seconds: u64) -> Value {
    let mut doc = board("select 0", false);
    let (mut nodes, mut queries) = (json!({}), json!({}));
    for (i, statement) in statements.iter().enumerate() {
        let (q, n) = (format!("q_{}", i + 1), format!("n_{}", i + 1));
        nodes[&n] = json!({ "id": n, "kind": "query", "x": 0, "y": i * 80, "w": 280, "h": 56, "z": i + 1, "spec": {}, "queryId": q });
        queries[&q] = json!({ "connectionId": "c-pg", "kind": "SQL", "statement": statement, "parameters": [], "refresh": { "everySeconds": 600, "timeoutSeconds": timeout_seconds } });
    }
    doc["nodes"] = nodes;
    doc["queries"] = queries;
    doc
}

fn reading(v: Value) -> Value {
    read_at(v, "2026-12-24T12:00:00.000Z")
}

fn read_at(v: Value, at: &str) -> Value {
    json!({ "reading": { "columns": ["v"], "rows": [{ "v": v }], "at": at, "rowCount": 1, "truncated": false } })
}

fn code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or_default()
}

async fn create(c: &Client, owner: &str, name: &str) -> (String, String) {
    let (status, body) = c.post("/api/runners", Some(owner), json!({ "name": name })).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    (body["id"].as_str().unwrap().into(), body["token"].as_str().unwrap().into())
}

async fn open(c: &Client, token: &str, connections: &str) -> reqwest::Response {
    let hello = json!({ "connections": serde_json::from_str::<Value>(connections).unwrap(), "version": "0.1.0" });
    c.http.post(format!("{}/api/runner/stream", c.base)).bearer_auth(token).json(&hello).send().await.unwrap()
}

async fn stream(c: &Client, token: &str) -> Events {
    let mut events = Events::new(open(c, token, PG).await);
    assert_eq!(events.next().await.unwrap().0, "ready", "the first event");
    events
}

async fn answer(c: &Client, token: &str, job: &Value, outcome: Value) -> (StatusCode, Value) {
    c.post(&format!("/api/runner/jobs/{}", job["job"].as_str().unwrap()), Some(token), outcome).await
}

async fn publish_share(c: &Client, owner: &str, doc: Value) -> String {
    let (status, share) = c.post("/api/shares", Some(owner), publish(doc, vec![], vec![])).await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    share["id"].as_str().unwrap().into()
}

/// The next update of `key` that `pred` accepts, failing on a `version` event.
async fn update(events: &mut Events, key: &str, pred: impl Fn(&Value) -> bool) -> Value {
    loop {
        let (name, data) = events.next().await.expect("the viewer stream is open");
        assert_ne!(name, "version", "runners change without a version event");
        if name == "update" && data["key"] == key && pred(&data) {
            return data;
        }
    }
}

fn settled(u: &Value) -> bool {
    u.get("reading").is_some() || u.get("error").is_some()
}

fn unread(u: &Value) -> bool {
    u.get("reading").is_none() && u.get("error").is_none()
}

/// `desktopQueries` and `runnerQueries` of the share.
async fn split(c: &Client, owner: &str, id: &str) -> (Value, Value) {
    let (status, share) = c.get(&format!("/api/shares/{id}"), Some(owner)).await;
    assert_eq!(status, StatusCode::OK, "{share}");
    (share["desktopQueries"].clone(), share["runnerQueries"].clone())
}

async fn runner_list(c: &Client, owner: &str) -> Vec<Value> {
    let (status, body) = c.get("/api/runners", Some(owner)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["items"].as_array().cloned().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn owners_create_list_and_delete_runners() {
    let dir = temp("runners-crud");
    let running = server(&dir, false).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-n", Some("ownern@example.com"), Some("org-a"));
    let colleague = issuer().await.token("colleague-n", Some("colleaguen@example.com"), Some("org-a"));

    let (status, created) = c.post("/api/runners", Some(&owner), json!({ "name": "  Planta norte  " })).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let id = created["id"].as_str().unwrap().to_string();
    let token = created["token"].as_str().unwrap().to_string();
    let (token_id, secret) = token.split_once('.').unwrap();
    assert_eq!((token_id, id.len(), secret.len()), (id.as_str(), 22, 43));
    assert_eq!((created["name"].as_str(), created["online"].as_bool(), &created["lastSeenAt"], &created["connections"]), (Some("Planta norte"), Some(false), &Value::Null, &json!([])));
    tokio::time::sleep(Duration::from_millis(5)).await;
    let (second, _) = create(&c, &owner, "Bodega").await;

    let items = runner_list(&c, &owner).await;
    assert_eq!(items.iter().map(|r| r["id"].as_str().unwrap()).collect::<Vec<_>>(), [second.as_str(), id.as_str()], "newest first");
    assert!(items.iter().all(|r| r.get("token").is_none()), "the token is shown only at creation");
    assert!(runner_list(&c, &colleague).await.is_empty(), "the caller's scope only");

    for name in [json!(""), json!("   "), json!("n".repeat(81))] {
        let (status, body) = c.post("/api/runners", Some(&owner), json!({ "name": name })).await;
        assert_eq!((status, code(&body)), (StatusCode::BAD_REQUEST, "invalid_request"));
    }
    assert_eq!(c.post("/api/runners", Some(&owner), json!({ "name": "Nodo", "extra": 1 })).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(c.post("/api/runners", None, json!({ "name": "Nodo" })).await.0, StatusCode::UNAUTHORIZED);
    for i in 2..10 {
        create(&c, &owner, &format!("Nodo {i}")).await;
    }
    let (status, body) = c.post("/api/runners", Some(&owner), json!({ "name": "Once" })).await;
    assert_eq!((status, code(&body)), (StatusCode::CONFLICT, "runner_limit"));
    create(&c, &colleague, "Nodo de un colega").await;

    let refused = |res: reqwest::Response| async move {
        let status = res.status();
        let body: Value = res.json().await.unwrap();
        (status, code(&body).to_string())
    };
    let unauthenticated = (StatusCode::UNAUTHORIZED, "unauthenticated".to_string());
    let hello = json!({ "connections": [{ "id": "c-pg", "type": "POSTGRESQL" }], "version": "0.1.0" });
    let no_token = c.http.post(format!("{}/api/runner/stream", c.base)).json(&hello).send().await.unwrap();
    assert_eq!(refused(no_token).await, unauthenticated);
    for bad in ["nada".to_string(), format!("{id}.{}", "x".repeat(43)), format!("{second}.{secret}"), format!("{id}{secret}"), owner.clone()] {
        assert_eq!(refused(open(&c, &bad, PG).await).await, unauthenticated, "{bad}");
    }
    let job = c.http.post(format!("{}/api/runner/jobs/j1", c.base)).bearer_auth("nada").json(&reading(json!(1))).send().await.unwrap();
    assert_eq!(refused(job).await, unauthenticated);

    for connections in ["[]", r#"[{ "id": "c-pg", "type": "ORACLE" }]"#, r#"[{ "id": "c-pg", "type": "POSTGRESQL" }, { "id": "c-pg", "type": "ODOO" }]"#, r#"[{ "id": "con espacio", "type": "ODOO" }]"#] {
        assert_eq!(refused(open(&c, &token, connections).await).await, (StatusCode::BAD_REQUEST, "invalid_request".into()), "{connections}");
    }

    let path = format!("/api/runners/{id}");
    assert_eq!(c.call(Method::DELETE, &path, Some(&colleague), None).await.0, StatusCode::NOT_FOUND, "another scope");
    assert_eq!(c.call(Method::DELETE, "/api/runners/nada", Some(&owner), None).await.0, StatusCode::NOT_FOUND);
    assert_eq!(c.call(Method::DELETE, &path, Some(&owner), None).await.0, StatusCode::NO_CONTENT);
    assert_eq!(c.call(Method::DELETE, &path, Some(&owner), None).await.0, StatusCode::NOT_FOUND);
    assert_eq!(refused(open(&c, &token, PG).await).await, unauthenticated, "a deleted runner's token");
    create(&c, &owner, "Nodo nuevo").await;

    let text = String::from_utf8_lossy(&logs().0.lock().unwrap()).to_string();
    assert!(!text.contains(secret), "the token's secret is in no log line");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_runner_runs_the_queries_of_the_connections_it_declares() {
    let dir = temp("runners-flow");
    let running = server(&dir, false).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-m", Some("ownerm@example.com"), Some("org-a"));
    let (runner, token) = create(&c, &owner, "Planta norte").await;
    let statements = ["select 1 as v", "select 2 as v", "select 3 as v", "select 4 as v", "select 5 as v"];
    let id = publish_share(&c, &owner, queries(&statements, 10)).await;
    let all = json!(["q_1", "q_2", "q_3", "q_4", "q_5"]);
    assert_eq!(split(&c, &owner, &id).await, (all.clone(), json!([])));

    let mut node = Events::new(open(&c, &token, PG).await);
    let (name, ready) = node.next().await.unwrap();
    assert_eq!((name.as_str(), ready), ("ready", json!({ "runner": runner, "name": "Planta norte", "connections": ["c-pg"] })));
    let expected: Vec<Value> = (1..=5).map(|i| json!({ "query": format!("q_{i}"), "runner": runner, "runnerName": "Planta norte" })).collect();
    assert_eq!(split(&c, &owner, &id).await, (json!([]), json!(expected)));
    let listed = runner_list(&c, &owner).await;
    assert_eq!((listed[0]["online"].as_bool(), &listed[0]["connections"]), (Some(true), &serde_json::from_str::<Value>(PG).unwrap()));
    let seen_at_open = listed[0]["lastSeenAt"].as_str().unwrap().to_string();

    let mut view = c.events(&format!("/api/view/{id}/events"), Some(&owner)).await;
    assert_eq!(view.next().await.unwrap().0, "ready");
    let big = "x".repeat(9 * 1024 * 1024);
    let over = "x".repeat(8 * 1024 * 1024 + 10 * 1024);
    for _ in &statements {
        let run = node.until("a run", |n, _| n == "run").await;
        assert_eq!((run["share"].as_str(), run["board"].as_str(), run["request"]["connectionId"].as_str()), (Some(id.as_str()), Some("Planta"), Some("c-pg")));
        assert_eq!((run["request"]["kind"].as_str(), run["limits"]["timeoutMs"].as_u64()), (Some("SQL"), Some(10_000)));
        let statement = run["request"]["statement"].as_str().unwrap();
        let (status, body) = match statement {
            "select 1 as v" => answer(&c, &token, &run, reading(json!(7))).await,
            "select 2 as v" => answer(&c, &token, &run, json!({ "error": { "kind": "credential", "message": "Clave rechazada por pg_hba", "stage": "auth" } })).await,
            "select 3 as v" => answer(&c, &token, &run, json!({ "reading": { "columns": ["v"], "rows": [], "at": "ayer", "rowCount": 0, "truncated": false } })).await,
            "select 4 as v" => answer(&c, &token, &run, reading(json!(big))).await,
            _ => answer(&c, &token, &run, reading(json!(over))).await,
        };
        let expected = match statement {
            "select 1 as v" | "select 2 as v" => (StatusCode::NO_CONTENT, ""),
            "select 3 as v" => (StatusCode::BAD_REQUEST, "invalid_request"),
            _ => (StatusCode::PAYLOAD_TOO_LARGE, "body_too_large"),
        };
        assert_eq!((status, code(&body)), expected, "{statement}");
        assert_eq!(answer(&c, &token, &run, reading(json!(8))).await.0, StatusCode::NOT_FOUND, "a job is answered once");
    }
    let mut states = BTreeMap::new();
    while states.len() < statements.len() {
        let (name, u) = view.next().await.expect("the viewer stream is open");
        if name == "update" && settled(&u) {
            states.insert(u["key"].as_str().unwrap().to_string(), u);
        }
    }
    assert_eq!(rows(&states["q_1"]), vec![json!({ "v": 7 })]);
    let failed = |q: &str| (states[q]["error"]["kind"].as_str().unwrap().to_string(), states[q]["error"]["message"].as_str().unwrap().to_string());
    assert_eq!(failed("q_2"), ("credential".into(), "La base de datos rechazó la credencial.".into()));
    assert!(!states["q_2"].to_string().contains("pg_hba"), "the runner's message stays on the server");
    let on_runner = "La consulta falló en el nodo.".to_string();
    assert_eq!(failed("q_3"), ("invalid".into(), on_runner.clone()));
    assert_eq!((failed("q_4"), failed("q_5")), (("limit".into(), on_runner.clone()), ("limit".into(), on_runner)));
    let (status, body) = c.post("/api/runner/jobs/nada", Some(&token), reading(json!(1))).await;
    assert_eq!((status, code(&body)), (StatusCode::NOT_FOUND, "not_found"));
    assert!(runner_list(&c, &owner).await[0]["lastSeenAt"].as_str().unwrap() > seen_at_open.as_str(), "a result updates lastSeenAt");

    let push = json!({ "data": { "q_1": reading(json!(9))["reading"] } });
    let (status, stored) = c.call(Method::PUT, &format!("/api/shares/{id}/data"), Some(&owner), Some(push)).await;
    assert_eq!((status, stored), (StatusCode::OK, json!({ "stored": [] })), "rows of a runner query are ignored");

    assert_eq!(c.call(Method::DELETE, &format!("/api/runners/{runner}"), Some(&owner), None).await.0, StatusCode::NO_CONTENT);
    let revoked = node.until("revoked", |n, _| n == "revoked").await;
    assert_eq!(revoked, json!({ "reason": "deleted" }));
    assert!(node.next().await.is_none(), "the stream ends");
    assert_eq!(split(&c, &owner, &id).await, (all, json!([])));
    let back = update(&mut view, "q_1", |u| u["origin"] == "snapshot").await;
    assert_eq!(rows(&back), vec![json!({ "v": 7 })], "the viewer receives the last rows the runner read, as desktop rows");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_without_an_answer_fails_after_its_timeout() {
    let dir = temp("runners-timeout");
    let running = server_with(&dir, false, |c| c.sse_heartbeat_seconds = 1).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-t", Some("ownert@example.com"), Some("org-a"));
    let (_, token) = create(&c, &owner, "Lento").await;
    let id = publish_share(&c, &owner, queries(&["select 1 as v"], 5)).await;
    let mut node = stream(&c, &token).await;
    let mut view = c.events(&format!("/api/view/{id}/events"), Some(&owner)).await;
    let run = node.until("a run", |n, _| n == "run").await;
    let started = std::time::Instant::now();
    let failed = update(&mut view, "q_1", settled).await;
    assert!(started.elapsed() >= Duration::from_secs(14), "the timeout plus 10 s: {:?}", started.elapsed());
    assert_eq!((failed["error"]["kind"].as_str(), failed["error"]["stage"].as_str(), failed["error"]["message"].as_str()), (Some("upstream"), Some("timeout"), Some("La consulta no terminó a tiempo.")));
    assert_eq!(answer(&c, &token, &run, reading(json!(1))).await.0, StatusCode::NOT_FOUND, "a late answer");
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_stream_replaces_the_first_and_a_closed_stream_returns_the_queries_to_the_desktop() {
    let dir = temp("runners-replace");
    let running = server_with(&dir, false, |c| c.sse_heartbeat_seconds = 1).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-p", Some("ownerp@example.com"), Some("org-a"));
    let (runner, token) = create(&c, &owner, "Planta sur").await;
    let id = publish_share(&c, &owner, queries(&["select 1 as v"], 10)).await;
    let mut view = c.events(&format!("/api/view/{id}/events"), Some(&owner)).await;
    update(&mut view, "q_1", unread).await;

    let mut first = stream(&c, &token).await;
    let lost = first.until("a run", |n, _| n == "run").await;
    let mut second = stream(&c, &token).await;
    assert_eq!(first.until("revoked", |n, _| n == "revoked").await, json!({ "reason": "replaced" }));
    assert!(first.next().await.is_none());
    let run = second.until("a run", |n, _| n == "run").await;
    assert_eq!(answer(&c, &token, &lost, reading(json!(1))).await.0, StatusCode::NOT_FOUND, "a job of the replaced stream");
    assert_eq!(answer(&c, &token, &run, reading(json!(2))).await.0, StatusCode::NO_CONTENT);
    assert_eq!(rows(&update(&mut view, "q_1", settled).await), vec![json!({ "v": 2 })]);
    assert_eq!(runner_list(&c, &owner).await[0]["online"], true);

    drop(second);
    let offline = async {
        while runner_list(&c, &owner).await[0]["online"] == true {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), offline).await.expect("the server notices the closed stream");
    update(&mut view, "q_1", |u| u["origin"] == "snapshot" && rows(u) == vec![json!({ "v": 2 })]).await;
    assert_eq!(split(&c, &owner, &id).await, (json!(["q_1"]), json!([])));
    assert_eq!(runner_list(&c, &owner).await[0]["id"], runner.as_str());
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn viewers_get_the_last_rows_a_runner_read() {
    let dir = temp("runners-rows");
    let running = server_with(&dir, false, |c| c.sse_heartbeat_seconds = 1).await;
    let c = Client::new(&running);
    let owner = issuer().await.token("owner-k", Some("ownerk@example.com"), Some("org-a"));
    let (_, token) = create(&c, &owner, "Planta este").await;
    let mut doc = queries(&["select 1 as v"], 10);
    doc["queries"]["q_1"]["refresh"]["everySeconds"] = 10.into();
    let id = publish_share(&c, &owner, doc).await;
    let events = format!("/api/view/{id}/events");
    let mut node = stream(&c, &token).await;
    let mut view = c.events(&events, Some(&owner)).await;
    let (first, again) = ("2026-12-24T12:00:00.000Z", "2026-12-24T12:00:10.000Z");
    for at in [first, again] {
        let run = node.until("a run", |n, _| n == "run").await;
        assert_eq!(answer(&c, &token, &run, read_at(json!(7), at)).await.0, StatusCode::NO_CONTENT);
        update(&mut view, "q_1", |u| u["readingAt"] == at).await;
    }
    drop(view);
    drop(node);
    let offline = async {
        while runner_list(&c, &owner).await[0]["online"] == true {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), offline).await.expect("the server notices the closed stream");

    let mut late = c.events(&events, Some(&owner)).await;
    let kept = update(&mut late, "q_1", |u| u.get("reading").is_some()).await;
    assert_eq!((kept["origin"].as_str(), kept["readingAt"].as_str()), (Some("snapshot"), Some(again)), "the rows read again keep their new time");
    assert_eq!(rows(&kept), vec![json!({ "v": 7 })]);
    drop(late);

    let mut node = stream(&c, &token).await;
    let mut early = c.events(&events, Some(&owner)).await;
    let before = update(&mut early, "q_1", |u| u.get("reading").is_some()).await;
    assert_eq!((before["origin"].as_str(), before["readingAt"].as_str(), rows(&before)), (Some("snapshot"), Some(again), vec![json!({ "v": 7 })]), "before the runner's first run");
    let run = node.until("a run", |n, _| n == "run").await;
    assert_eq!(answer(&c, &token, &run, read_at(json!(8), "2026-12-24T12:01:00.000Z")).await.0, StatusCode::NO_CONTENT);
    assert_eq!(rows(&update(&mut early, "q_1", |u| u.get("reading").is_some()).await), vec![json!({ "v": 8 })]);
    let stored: Value = serde_json::from_str(&running.app.db.readings(&id).unwrap()[0].1).unwrap();
    assert_eq!((stored["at"].as_str(), &stored["rows"]), (Some("2026-12-24T12:01:00.000Z"), &json!([{ "v": 8 }])));
    running.stop().await;
    let _ = std::fs::remove_dir_all(&dir);
}
