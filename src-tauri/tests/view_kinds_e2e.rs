//! Real Claude Code reads `board_reference`, queries a throwaway SQLite file and adds a view
//! of one of the D3 kinds through the real `trama mcp` bridge; a scripted stand-in answers for
//! the window: `cargo test --test view_kinds_e2e -- --ignored --nocapture`.
//! The recorded patches go to `$TRAMA_E2E_OUT` (default: the temp dir) for the TypeScript
//! check: `TRAMA_E2E_PATCH=<file> pnpm vitest run src/mcp/e2e.test.ts`.

use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncWriteExt;
use trama_lib::mcp::channel::{self, Endpoint, Request};

const CONNECTION: &str = "c_flota";

fn board() -> Value {
    json!({
        "id": "b_test", "title": "Flota", "updatedAt": "2026-11-29T00:00:00Z", "frames": {}, "queries": {}, "edges": {},
        "nodes": { "n_hola": { "id": "n_hola", "kind": "note", "x": 0, "y": 0, "w": 220, "h": 140, "z": 1, "spec": { "text": "Flota de reparto" } } }
    })
}

fn seed(path: &Path) {
    let db = Connection::open(path).unwrap();
    db.execute_batch("create table posiciones (unidad text, lat real, lon real, velocidad integer, estado text, ts text);").unwrap();
    for i in 0..24 {
        let estado = match i % 8 {
            0 => "detenido",
            5 => "sin señal",
            _ => "en ruta",
        };
        let lat = -33.0 - f64::from(i) * 0.05;
        let lon = -70.6 - f64::from(i % 5) * 0.07;
        db.execute(
            "insert into posiciones values (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![format!("V-{}", 100 + i), lat, lon, 40 + i, estado, format!("2026-11-29T10:{:02}:00Z", i)],
        )
        .unwrap();
    }
}

fn cell(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => json!(n),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
        ValueRef::Blob(_) => Value::Null,
    }
}

/// Runs a read-only statement the way `query_run` answers: columns, rows, rowCount, truncated.
fn run(path: &Path, statement: &str) -> Value {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let mut st = match db.prepare(statement) {
        Ok(st) => st,
        Err(e) => return json!({ "error": { "code": "upstream_failed", "message": e.to_string(), "stage": "query" } }),
    };
    let columns: Vec<String> = st.column_names().map(|c| c.to_string()).collect();
    let mut rows = Vec::new();
    let mut q = st.query([]).unwrap();
    while let Some(r) = q.next().unwrap() {
        let mut row = Map::new();
        for (i, c) in columns.iter().enumerate() {
            row.insert(c.clone(), cell(r.get_ref(i).unwrap()));
        }
        rows.push(Value::Object(row));
    }
    let n = rows.len();
    json!({ "ok": { "columns": columns, "rows": rows.into_iter().take(50).collect::<Vec<_>>(), "rowCount": n, "truncated": n > 50 } })
}

fn created(ops: &Value) -> Value {
    let mut out = Map::new();
    for op in ops.as_array().into_iter().flatten() {
        let Some(r) = op["ref"].as_str() else { continue };
        let prefix = if op["op"] == "add_query" { "q" } else { "n" };
        out.insert(r.to_string(), json!(format!("{prefix}_{r}")));
    }
    Value::Object(out)
}

fn answer(tool: &str, args: &Value, db: &Path, patches: &Mutex<Vec<Value>>) -> Value {
    match tool {
        "board_list" => json!({ "ok": { "project": { "name": "E2E", "path": "/tmp" }, "openBoardId": "b_test", "boards": [{ "id": "b_test", "title": "Flota", "nodeCount": 1 }] } }),
        "board_get" => json!({ "ok": { "revision": "r1", "open": true, "board": board() } }),
        "board_patch" => {
            patches.lock().unwrap().push(args.clone());
            json!({ "ok": { "revision": "r2", "created": created(&args["ops"]), "applied": args["ops"].as_array().map_or(0, Vec::len), "open": true } })
        }
        "connection_list" => json!({ "ok": { "connections": [{
            "id": CONNECTION, "name": "Flota", "type": "SQLITE", "target": db.display().to_string(), "settings": {},
            "status": "active", "origin": "local", "credential": null, "useCount": 0, "operationKind": "SQL"
        }] } }),
        "connection_schema" => json!({ "ok": { "schemas": [{ "name": "main", "tables": [{ "name": "posiciones", "kind": "table", "columns": [
            { "name": "unidad", "type": "TEXT" }, { "name": "lat", "type": "REAL" }, { "name": "lon", "type": "REAL" },
            { "name": "velocidad", "type": "INTEGER" }, { "name": "estado", "type": "TEXT" }, { "name": "ts", "type": "TEXT" }
        ] }] }], "truncated": false } }),
        "query_run" => run(db, args["statement"].as_str().unwrap_or("")),
        "project_info" => json!({ "ok": { "project": { "name": "E2E", "path": "/tmp" } } }),
        _ => channel::error("unknown_tool", "not in this test"),
    }
}

fn live_views(patches: &[Value]) -> Vec<Value> {
    patches
        .iter()
        .flat_map(|p| p["ops"].as_array().cloned().unwrap_or_default())
        .filter(|op| op["op"] == "add_node" && op["kind"] == "live")
        .map(|op| op["view"].clone())
        .collect()
}

#[test]
#[ignore = "runs the real claude CLI"]
fn claude_builds_a_d3_view_from_the_reference() {
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("trama-kinds-e2e-{pid}"));
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("flota.db");
    seed(&db);
    let patches = Arc::new(Mutex::new(Vec::<Value>::new()));
    let token = channel::new_token();
    let listener = rt.block_on(tokio::net::TcpListener::bind(("127.0.0.1", 0))).unwrap();
    channel::write_endpoint(&Endpoint { port: listener.local_addr().unwrap().port(), token: token.clone(), pid }).unwrap();

    let (seen, db_path) = (patches.clone(), db.clone());
    rt.spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let line = channel::read_line(&mut stream).await.unwrap_or_default();
            let Ok(req) = serde_json::from_str::<Request>(&line) else { continue };
            assert!(channel::token_matches(&req.token, &token));
            println!("call: {} {}", req.call.tool, req.call.args);
            let reply = answer(&req.call.tool, &req.call.args, &db_path, &seen);
            let mut out = serde_json::to_string(&reply).unwrap();
            out.push('\n');
            let _ = stream.write_all(out.as_bytes()).await;
        }
    });

    let config = dir.join("mcp.json");
    let exe = env!("CARGO_BIN_EXE_trama");
    std::fs::write(&config, json!({ "mcpServers": { "trama": { "type": "stdio", "command": exe, "args": ["mcp"], "env": { "TRAMA_MCP_HOST_PID": pid.to_string() } } } }).to_string()).unwrap();
    let prompt = "Use only the Trama MCP tools. Read board_reference first. On the open board, show where each vehicle of the \
        database is now and how it moves between readings, coloured by its state: find the connection and its table, run a \
        query to see the columns, then add the query, its query node and one live view of the most fitting view kind in a \
        single board_patch. Then reply with exactly: listo";
    let tools = ["board_reference", "board_list", "board_get", "board_patch", "connection_list", "connection_schema", "query_run"]
        .map(|t| format!("mcp__trama__{t}"))
        .join(",");
    let out = Command::new("claude")
        .args(["-p", prompt, "--model", "haiku", "--mcp-config"])
        .arg(&config)
        .args(["--strict-mcp-config", "--allowedTools", &tools])
        .current_dir(&dir)
        .stdin(Stdio::null())
        .output()
        .expect("claude runs");
    println!("claude: {}", String::from_utf8_lossy(&out.stdout));
    channel::remove_endpoint(pid);

    let recorded = patches.lock().unwrap().clone();
    let file: PathBuf = std::env::var_os("TRAMA_E2E_OUT").map_or_else(|| std::env::temp_dir().join("trama-kinds-e2e.json"), PathBuf::from);
    std::fs::write(&file, json!({ "board": board(), "connection": CONNECTION, "patches": recorded }).to_string()).unwrap();
    println!("patches: {}", file.display());
    let _ = std::fs::remove_dir_all(&dir);

    let views = live_views(&recorded);
    assert_eq!(views.len(), 1, "{recorded:#?}");
    let view = &views[0];
    assert_eq!(view["kind"], "map", "{view:#}");
    for (role, column) in [("key", "unidad"), ("lat", "lat"), ("lon", "lon"), ("state", "estado")] {
        assert_eq!(view["spec"][role], column, "{view:#}");
    }
}
