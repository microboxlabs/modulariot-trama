//! Real Claude Code against the real `trama mcp` bridge, with a scripted stand-in for the Trama
//! window that answers board calls and records the presence events the host would emit:
//! `cargo test --test agent_presence_e2e -- --ignored --nocapture`.
//! Uses a throwaway folder, `--strict-mcp-config` and an allow-list of four Trama tools.

use serde_json::{json, Value};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncWriteExt;
use trama_lib::mcp::channel::{self, Endpoint, Request};
use trama_lib::mcp::host::traced;
use trama_lib::mcp::presence::{self, Phase};

fn board() -> Value {
    json!({
        "id": "b_test", "title": "Prueba", "updatedAt": "2026-11-29T00:00:00Z", "frames": {}, "queries": {}, "edges": {},
        "nodes": { "n_hola": { "id": "n_hola", "kind": "note", "x": 0, "y": 0, "w": 220, "h": 140, "z": 1, "spec": { "text": "Hola" } } }
    })
}

fn answer(tool: &str) -> Value {
    match tool {
        "board_list" => json!({ "ok": { "project": { "name": "E2E", "path": "/tmp" }, "openBoardId": "b_test", "boards": [{ "id": "b_test", "title": "Prueba", "nodeCount": 1 }] } }),
        "board_get" => json!({ "ok": { "revision": "r1", "open": true, "board": board() } }),
        "board_patch" => json!({ "ok": { "revision": "r2", "created": {}, "applied": 1, "open": true } }),
        "board_focus" => json!({ "ok": { "boardId": "b_test", "focused": true } }),
        "project_info" => json!({ "ok": { "project": { "name": "E2E", "path": "/tmp" } } }),
        _ => channel::error("unknown_tool", "not in this test"),
    }
}

#[test]
#[ignore = "runs the real claude CLI"]
fn claude_calls_emit_presence_in_order() {
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let events = Arc::new(Mutex::new(Vec::<String>::new()));
    let token = channel::new_token();
    let pid = std::process::id();
    let listener = rt.block_on(tokio::net::TcpListener::bind(("127.0.0.1", 0))).unwrap();
    channel::write_endpoint(&Endpoint { port: listener.local_addr().unwrap().port(), token: token.clone(), pid }).unwrap();

    let log = events.clone();
    let tok = token.clone();
    rt.spawn(async move {
        let mut id = 0;
        while let Ok((mut stream, _)) = listener.accept().await {
            id += 1;
            let line = channel::read_line(&mut stream).await.unwrap_or_default();
            let Ok(req) = serde_json::from_str::<Request>(&line) else { continue };
            assert!(channel::token_matches(&req.token, &tok));
            let call = req.call;
            let l = log.clone();
            let notify = move |p: &presence::Presence| {
                let phase = if p.phase == Phase::Start { "start" } else { "end" };
                let line = format!("{phase} {} nodes={:?} ok={:?} note={:?}", p.tool, p.node_ids, p.ok, p.note);
                println!("presence: {line}");
                l.lock().unwrap().push(line);
            };
            let tool = call.tool.clone();
            let reply = traced(presence::start(id, &call), notify, async move { answer(&tool) }).await;
            let mut out = serde_json::to_string(&reply).unwrap();
            out.push('\n');
            let _ = stream.write_all(out.as_bytes()).await;
        }
    });

    let dir = std::env::temp_dir().join(format!("trama-presence-e2e-{pid}"));
    std::fs::create_dir_all(&dir).unwrap();
    let config = dir.join("mcp.json");
    let exe = env!("CARGO_BIN_EXE_trama");
    std::fs::write(&config, json!({ "mcpServers": { "trama": { "type": "stdio", "command": exe, "args": ["mcp"], "env": { "TRAMA_MCP_HOST_PID": pid.to_string() } } } }).to_string()).unwrap();
    let prompt = "Use only the Trama MCP tools. 1) board_list. 2) board_get on the open board. 3) board_focus on node n_hola with note \"Reviso la nota\". 4) one board_patch with ifMatch r1 that sets the text of n_hola to \"Hola mundo\". Then reply with exactly: listo";
    let out = Command::new("claude")
        .args(["-p", prompt, "--model", "haiku", "--mcp-config"])
        .arg(&config)
        .args(["--strict-mcp-config", "--allowedTools", "mcp__trama__board_list,mcp__trama__board_get,mcp__trama__board_focus,mcp__trama__board_patch"])
        .current_dir(&dir)
        .stdin(Stdio::null())
        .output()
        .expect("claude runs");
    println!("claude: {}", String::from_utf8_lossy(&out.stdout));
    channel::remove_endpoint(pid);
    let _ = std::fs::remove_dir_all(&dir);

    let seen = events.lock().unwrap().clone();
    let calls: Vec<&String> = seen.iter().filter(|l| !l.contains("project_info")).collect();
    for pair in calls.chunks(2) {
        assert!(pair[0].starts_with("start ") && pair.get(1).is_some_and(|e| e.starts_with("end ")), "{seen:#?}");
        assert_eq!(pair[0].split_whitespace().nth(1), pair[1].split_whitespace().nth(1));
    }
    let tools: Vec<&str> = calls.iter().step_by(2).filter_map(|l| l.split_whitespace().nth(1)).collect();
    for t in ["board_list", "board_get", "board_focus", "board_patch"] {
        assert!(tools.contains(&t), "missing {t}: {seen:#?}");
    }
    assert!(seen.iter().any(|l| l.starts_with("start board_patch") && l.contains("n_hola")), "{seen:#?}");
}
