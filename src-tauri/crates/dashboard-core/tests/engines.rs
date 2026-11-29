//! SQL operations against real servers on loopback. Each test runs only when
//! its variables are set and prints a skip notice otherwise:
//! `TRAMA_TEST_PG_PORT`, `TRAMA_TEST_PG_USER`, `TRAMA_TEST_PG_PASSWORD`
//! (and the same with `MYSQL` or `MARIADB`). The user needs rights to create
//! a database; the test creates `trama_test` and drops nothing else.

use dashboard_core::{Actor, ErrorKind, RunLimits, Stage, State, Store, Subject};
use serde_json::{json, Value};
use sqlx::{ConnectOptions, Connection};
use std::time::Duration;

struct Server {
    port: u16,
    user: String,
    password: String,
}

fn server(prefix: &str) -> Option<Server> {
    let var = |k: &str| std::env::var(format!("TRAMA_TEST_{prefix}_{k}")).ok();
    match (var("PORT"), var("USER"), var("PASSWORD")) {
        (Some(p), Some(user), Some(password)) => Some(Server { port: p.parse().ok()?, user, password }),
        _ => {
            eprintln!("skipped: TRAMA_TEST_{prefix}_PORT, _USER and _PASSWORD are not set");
            None
        }
    }
}

fn me() -> Actor {
    Actor::person()
}

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("dashboard-core-engines-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn no_secret_in(dir: &std::path::Path, secret: &str) {
    for entry in std::fs::read_dir(dir).unwrap().filter_map(Result::ok) {
        let text = String::from_utf8_lossy(&std::fs::read(entry.path()).unwrap()).into_owned();
        assert!(!text.contains(secret), "{:?} holds the password", entry.path());
    }
}

const WRITES: &[&str] = &[
    "INSERT INTO t (id, name) VALUES (99, 'x')",
    "UPDATE t SET name = 'changed'",
    "DELETE FROM t",
    "CREATE TABLE u (a int)",
    "DROP TABLE t",
    "ALTER TABLE t ADD COLUMN extra int",
    "TRUNCATE t",
];

async fn check_writes_refused(store: &Store, ds: &str) -> Vec<String> {
    let mut codes = Vec::new();
    for (i, write) in WRITES.iter().enumerate() {
        let id = format!("w{i}");
        store.put_operation("local", ds, &id, &json!({ "name": id, "kind": "SQL", "statement": write })).unwrap();
        let e = store.run_operation("local", ds, &id, &Value::Null, RunLimits::default(), &me()).await.unwrap_err();
        assert_eq!(e.stage, Some(Stage::Query), "{write}: {e:?}");
        codes.push(format!("{write} -> {:?} {:?}", e.code, e.detail));
        let adhoc = store.run_query("local", ds, &json!({ "kind": "SQL", "statement": write }), &Value::Null, RunLimits::default(), &me()).await.unwrap_err();
        assert_eq!(adhoc.stage, Some(Stage::Query), "query {write}: {adhoc:?}");
    }
    codes
}

#[tokio::test(flavor = "multi_thread")]
async fn postgres_reads_and_refuses_writes() {
    let Some(srv) = server("PG") else { return };
    let admin = sqlx::postgres::PgConnectOptions::new_without_pgpass()
        .host("127.0.0.1")
        .port(srv.port)
        .username(&srv.user)
        .password(&srv.password)
        .database("postgres")
        .ssl_mode(sqlx::postgres::PgSslMode::Disable)
        .disable_statement_logging();
    let mut c = sqlx::PgConnection::connect_with(&admin).await.unwrap();
    sqlx::raw_sql("DROP DATABASE IF EXISTS trama_test").execute(&mut c).await.unwrap();
    sqlx::raw_sql("CREATE DATABASE trama_test").execute(&mut c).await.unwrap();
    c.close().await.unwrap();
    let mut c = sqlx::PgConnection::connect_with(&admin.clone().database("trama_test")).await.unwrap();
    sqlx::raw_sql(
        "CREATE SEQUENCE s;
         CREATE TYPE mood AS ENUM ('ok', 'mal');
         CREATE TABLE t (id int PRIMARY KEY, name text, price numeric(12,4), day date, at timestamptz, ok boolean,
                         uid uuid, doc jsonb, tags int[], m mood, raw bytea, f float8);
         INSERT INTO t VALUES
           (1, 'uno', 10.5, '2026-01-02', '2026-01-02T03:04:05Z', true, '00000000-0000-0000-0000-000000000001', '{\"a\":1}', '{1,2}', 'ok', '\\x00ff', 1.25),
           (2, 'dos', NULL, NULL, NULL, false, NULL, NULL, NULL, 'mal', NULL, NULL);",
    )
    .execute(&mut c)
    .await
    .unwrap();
    c.close().await.unwrap();

    let dir = temp_dir("pg");
    let store = Store::open(&dir.join("connections.db"), &"k".repeat(44)).unwrap();
    store.put_credential("local", "pg", &json!({ "name": "Admin local", "kind": "USERNAME_PASSWORD", "username": srv.user, "password": srv.password }), &me()).unwrap();
    let ds = store
        .create_datasource(
            "local",
            &json!({ "name": "Local", "type": "POSTGRESQL", "isActive": true, "credentialRef": "pg",
                     "settings": { "host": "127.0.0.1", "port": srv.port, "database": "trama_test", "tls": "disable" } }),
            &me(),
        )
        .unwrap();
    let t = store.test_datasource("local", &ds.id, &me()).await.unwrap();
    assert!(t.success, "{t:?}");

    store
        .put_operation(
            "local",
            &ds.id,
            "read",
            &json!({ "name": "Leer", "kind": "SQL",
                     "statement": "SELECT id, name, price, day, at, ok, uid, doc, tags, m, f FROM t WHERE id >= $1 AND (name = $2 OR $2 IS NULL) ORDER BY id",
                     "parameters": [{ "name": "min", "type": "number", "required": true }, { "name": "name", "type": "string" }] }),
        )
        .unwrap();
    let rows = store.run_operation("local", &ds.id, "read", &json!({ "min": 1 }), RunLimits::default(), &me()).await.unwrap();
    assert_eq!(
        serde_json::to_value(&rows.rows[0]).unwrap(),
        json!({ "id": 1, "name": "uno", "price": "10.5000", "day": "2026-01-02", "at": "2026-01-02T03:04:05Z", "ok": true,
                "uid": "00000000-0000-0000-0000-000000000001", "doc": "{\"a\":1}", "tags": [1, 2], "m": "ok", "f": 1.25 })
    );
    assert_eq!(rows.rows[1]["price"], Value::Null);
    let injected = store.run_operation("local", &ds.id, "read", &json!({ "min": 0, "name": "x' OR '1'='1" }), RunLimits::default(), &me()).await.unwrap();
    assert!(injected.rows.is_empty());
    let query = json!({ "kind": "SQL", "statement": "SELECT id, name FROM t WHERE id >= $1 AND (name = $2 OR $2 IS NULL) ORDER BY id",
                        "parameters": [{ "name": "min", "type": "number", "required": true }, { "name": "name", "type": "string" }] });
    let adhoc = store.run_query("local", &ds.id, &query, &json!({ "min": 2 }), RunLimits::default(), &me()).await.unwrap();
    assert_eq!(serde_json::to_value(&adhoc.rows).unwrap(), json!([{ "id": 2, "name": "dos" }]));
    let injected = store.run_query("local", &ds.id, &query, &json!({ "min": 0, "name": "x' OR '1'='1" }), RunLimits::default(), &me()).await.unwrap();
    assert!(injected.rows.is_empty());

    let refused = check_writes_refused(&store, &ds.id).await;
    eprintln!("postgres refusals:\n{}", refused.join("\n"));
    for (id, statement) in [("seq", "SELECT nextval('s')"), ("two", "SELECT 1; DELETE FROM t"), ("bytes", "SELECT raw FROM t WHERE id = 1")] {
        store.put_operation("local", &ds.id, id, &json!({ "name": id, "kind": "SQL", "statement": statement })).unwrap();
        let e = store.run_operation("local", &ds.id, id, &Value::Null, RunLimits::default(), &me()).await.unwrap_err();
        assert_eq!(e.stage, Some(Stage::Query), "{statement}: {e:?}");
    }
    store.put_operation("local", &ds.id, "slow", &json!({ "name": "slow", "kind": "SQL", "statement": "SELECT pg_sleep(5)" })).unwrap();
    let quick = RunLimits { timeout: Duration::from_millis(800), ..Default::default() };
    assert_eq!(store.run_operation("local", &ds.id, "slow", &Value::Null, quick, &me()).await.unwrap_err().kind, ErrorKind::Limit);

    let count = store.put_operation("local", &ds.id, "count", &json!({ "name": "count", "kind": "SQL", "statement": "SELECT count(*)::int AS n, max(name) AS last FROM t" })).unwrap();
    let after = store.run_operation("local", &ds.id, &count.id, &Value::Null, RunLimits::default(), &me()).await.unwrap();
    assert_eq!(serde_json::to_value(&after.rows).unwrap(), json!([{ "n": 2, "last": "uno" }]), "the data did not change");

    store.put_credential("local", "pg", &json!({ "kind": "USERNAME_PASSWORD", "username": srv.user, "password": "wrong-password-value" }), &me()).unwrap();
    let bad = store.test_datasource("local", &ds.id, &me()).await.unwrap();
    assert_eq!((bad.success, bad.stage, bad.code.as_deref()), (false, Some(Stage::Auth), Some("28P01")), "{bad:?}");
    assert_eq!(store.health("local", Subject::Credential, "pg").unwrap().state, State::Failing);
    let shown = format!("{bad:?}{:?}", store.activity("local", Subject::Connection, &ds.id).unwrap());
    assert!(!shown.contains(&srv.password) && !shown.contains("wrong-password-value"), "{shown}");

    store.put_credential("local", "pg", &json!({ "kind": "USERNAME_PASSWORD", "username": srv.user, "password": srv.password }), &me()).unwrap();
    let mut missing = ds.settings.clone().unwrap();
    missing["database"] = "no_such_db".into();
    let other = store
        .create_datasource("local", &json!({ "name": "Otra", "type": "POSTGRESQL", "isActive": true, "credentialRef": "pg", "settings": missing }), &me())
        .unwrap();
    let t = store.test_datasource("local", &other.id, &me()).await.unwrap();
    assert_eq!((t.stage, t.code.as_deref()), (Some(Stage::Config), Some("3D000")), "{t:?}");
    let mut refused_port = ds.settings.clone().unwrap();
    refused_port["port"] = 1.into();
    let closed = store
        .create_datasource("local", &json!({ "name": "Cerrada", "type": "POSTGRESQL", "isActive": true, "credentialRef": "pg", "settings": refused_port }), &me())
        .unwrap();
    assert_eq!(store.test_datasource("local", &closed.id, &me()).await.unwrap().stage, Some(Stage::Tcp));
    let mut verify = ds.settings.clone().unwrap();
    verify["tls"] = "verify".into();
    verify["host"] = "localhost".into();
    let tls = store
        .create_datasource("local", &json!({ "name": "TLS", "type": "POSTGRESQL", "isActive": true, "credentialRef": "pg", "settings": verify }), &me())
        .unwrap();
    assert_eq!(store.test_datasource("local", &tls.id, &me()).await.unwrap().stage, Some(Stage::Tls), "ssl=off on the server");

    drop(store);
    no_secret_in(&dir, &srv.password);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn postgres_schema_and_error_position() {
    let Some(srv) = server("PG") else { return };
    let admin = sqlx::postgres::PgConnectOptions::new_without_pgpass()
        .host("127.0.0.1")
        .port(srv.port)
        .username(&srv.user)
        .password(&srv.password)
        .database("postgres")
        .ssl_mode(sqlx::postgres::PgSslMode::Disable)
        .disable_statement_logging();
    let mut c = sqlx::PgConnection::connect_with(&admin).await.unwrap();
    sqlx::raw_sql("DROP DATABASE IF EXISTS trama_schema_test").execute(&mut c).await.unwrap();
    sqlx::raw_sql("CREATE DATABASE trama_schema_test").execute(&mut c).await.unwrap();
    c.close().await.unwrap();
    let mut c = sqlx::PgConnection::connect_with(&admin.clone().database("trama_schema_test")).await.unwrap();
    sqlx::raw_sql(
        "CREATE SCHEMA miot;
         CREATE TABLE \"MiotSymptoms\" (id int, \"Treatment\" varchar(64), at timestamptz);
         CREATE TABLE miot.readings (ts timestamp, value numeric(10,2));
         CREATE VIEW latest AS SELECT ts, value FROM miot.readings;
         CREATE TABLE t (id int);",
    )
    .execute(&mut c)
    .await
    .unwrap();
    c.close().await.unwrap();

    let dir = temp_dir("pg-schema");
    let store = Store::open(&dir.join("connections.db"), &"k".repeat(44)).unwrap();
    store.put_credential("local", "pg", &json!({ "name": "Admin local", "kind": "USERNAME_PASSWORD", "username": srv.user, "password": srv.password }), &me()).unwrap();
    let ds = store
        .create_datasource(
            "local",
            &json!({ "name": "Local", "type": "POSTGRESQL", "isActive": true, "credentialRef": "pg",
                     "settings": { "host": "127.0.0.1", "port": srv.port, "database": "trama_schema_test", "tls": "disable" } }),
            &me(),
        )
        .unwrap();
    let schema = store.connection_schema("local", &ds.id, false, &me()).await.unwrap();
    let json = serde_json::to_value(&*schema).unwrap();
    assert_eq!(json["defaultSchema"], "public");
    assert_eq!(json["truncated"], false);
    let names: Vec<String> = schema.schemas.iter().flat_map(|n| n.tables.iter().map(move |t| format!("{}.{}:{}", n.name, t.name, t.kind))).collect();
    assert_eq!(names, ["miot.readings:table", "public.MiotSymptoms:table", "public.latest:view", "public.t:table"]);
    let symptoms = &json["schemas"][1]["tables"][0]["columns"];
    assert_eq!(symptoms[1], json!({ "name": "Treatment", "type": "character varying(64)" }));
    assert_eq!(symptoms[2]["type"], "timestamp with time zone");
    assert_eq!(json["schemas"][0]["tables"][0]["columns"][1]["type"], "numeric(10,2)");
    let log = store.activity("local", Subject::Connection, &ds.id).unwrap();
    assert!(log.iter().any(|e| e.event == dashboard_core::EventKind::Schema && e.ok));

    let bad = store.run_query("local", &ds.id, &json!({ "kind": "SQL", "statement": "select nope from t" }), &Value::Null, RunLimits::default(), &me()).await.unwrap_err();
    assert_eq!(bad.position, Some(8), "{bad:?}");

    drop(store);
    no_secret_in(&dir, &srv.password);
    let _ = std::fs::remove_dir_all(&dir);
}

async fn mysql_family(prefix: &str, kind: &str) {
    let Some(srv) = server(prefix) else { return };
    let admin = sqlx::mysql::MySqlConnectOptions::new()
        .host("127.0.0.1")
        .port(srv.port)
        .username(&srv.user)
        .password(&srv.password)
        .ssl_mode(sqlx::mysql::MySqlSslMode::Preferred)
        .disable_statement_logging();
    let mut c = sqlx::MySqlConnection::connect_with(&admin).await.unwrap();
    sqlx::raw_sql(
        "DROP DATABASE IF EXISTS trama_test; CREATE DATABASE trama_test; USE trama_test;
         CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(20), price DECIMAL(12,4), day DATE, at DATETIME, ok BOOLEAN, doc JSON, raw BLOB);
         INSERT INTO t VALUES (1, 'uno', 10.5, '2026-01-02', '2026-01-02 03:04:05', TRUE, '{\"a\":1}', x'00ff'), (2, 'dos', NULL, NULL, NULL, FALSE, NULL, NULL);",
    )
    .execute(&mut c)
    .await
    .unwrap();
    c.close().await.unwrap();

    let dir = temp_dir(prefix);
    let store = Store::open(&dir.join("connections.db"), &"k".repeat(44)).unwrap();
    store.put_credential("local", "my", &json!({ "kind": "USERNAME_PASSWORD", "username": srv.user, "password": srv.password }), &me()).unwrap();
    let ds = store
        .create_datasource(
            "local",
            &json!({ "name": "Local", "type": kind, "isActive": true, "credentialRef": "my",
                     "settings": { "host": "127.0.0.1", "port": srv.port, "database": "trama_test", "tls": "require" } }),
            &me(),
        )
        .unwrap();
    let t = store.test_datasource("local", &ds.id, &me()).await.unwrap();
    assert!(t.success, "{t:?}");
    store
        .put_operation(
            "local",
            &ds.id,
            "read",
            &json!({ "name": "Leer", "kind": "SQL", "statement": "SELECT id, name, price, day, at, ok, doc FROM t WHERE id >= ? ORDER BY id",
                     "parameters": [{ "name": "min", "type": "number", "required": true }] }),
        )
        .unwrap();
    let rows = store.run_operation("local", &ds.id, "read", &json!({ "min": 1 }), RunLimits::default(), &me()).await.unwrap();
    assert_eq!(rows.rows[0]["price"], "10.5000");
    assert_eq!(rows.rows[0]["at"], "2026-01-02T03:04:05");
    let refused = check_writes_refused(&store, &ds.id).await;
    eprintln!("{kind} refusals:\n{}", refused.join("\n"));
    let count = store.put_operation("local", &ds.id, "count", &json!({ "name": "count", "kind": "SQL", "statement": "SELECT count(*) AS n FROM t" })).unwrap();
    let after = store.run_operation("local", &ds.id, &count.id, &Value::Null, RunLimits::default(), &me()).await.unwrap();
    assert_eq!(after.rows[0]["n"], 2);
    drop(store);
    no_secret_in(&dir, &srv.password);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn mysql_reads_and_refuses_writes() {
    mysql_family("MYSQL", "MYSQL").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn mariadb_reads_and_refuses_writes() {
    mysql_family("MARIADB", "MARIADB").await;
}

/// Needs a server with `ssl = on` whose certificate names `localhost` only and
/// is signed by the CA in `TRAMA_TEST_PGTLS_CA`.
#[tokio::test(flavor = "multi_thread")]
async fn postgres_ssl_modes() {
    let Some(srv) = server("PGTLS") else { return };
    let Ok(ca) = std::env::var("TRAMA_TEST_PGTLS_CA") else {
        eprintln!("skipped: TRAMA_TEST_PGTLS_CA is not set");
        return;
    };
    let dir = temp_dir("pgtls");
    let store = Store::open(&dir.join("connections.db"), &"k".repeat(44)).unwrap();
    store.put_credential("local", "pg", &json!({ "kind": "USERNAME_PASSWORD", "username": srv.user, "password": srv.password }), &me()).unwrap();
    let check = |host: &str, tls: &str, ca: Option<&str>| {
        let mut settings = json!({ "host": host, "port": srv.port, "database": "postgres", "tls": tls });
        if let Some(ca) = ca {
            settings["caCert"] = ca.into();
        }
        let ds = store
            .create_datasource("local", &json!({ "name": format!("{host} {tls}"), "type": "POSTGRESQL", "isActive": true, "credentialRef": "pg", "settings": settings }), &me())
            .unwrap();
        let store = &store;
        async move { store.test_datasource("local", &ds.id, &me()).await.unwrap() }
    };
    for mode in ["disable", "allow", "prefer", "require", "verify"] {
        let t = check("localhost", mode, None).await;
        assert_eq!(t.success, mode != "verify", "{mode}: {t:?}");
    }
    let t = check("localhost", "verify-ca", None).await;
    assert_eq!((t.success, t.stage), (false, Some(Stage::Tls)), "verify-ca without the CA: {t:?}");
    assert!(check("localhost", "verify-ca", Some(&ca)).await.success, "verify-ca with the CA");
    assert!(check("127.0.0.1", "verify-ca", Some(&ca)).await.success, "verify-ca ignores the name");
    assert!(check("localhost", "verify-full", Some(&ca)).await.success, "verify-full with the CA");
    let t = check("127.0.0.1", "verify-full", Some(&ca)).await;
    assert_eq!((t.success, t.stage), (false, Some(Stage::Tls)), "verify-full checks the name: {t:?}");
    drop(store);
    let _ = std::fs::remove_dir_all(&dir);
}
