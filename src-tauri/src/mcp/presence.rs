//! Where an agent is on the board and what it is doing, sent to the webview as
//! `agent-presence` events around every tool call. Ephemeral: never stored.

use super::channel::{Call, Reply};
use serde::Serialize;
use serde_json::Value;

pub const EVENT: &str = "agent-presence";
const MAX_IDS: usize = 64;
const MAX_TEXT: usize = 20_000;
const MAX_NOTE: usize = 140;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Start,
    End,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Presence {
    pub id: u64,
    pub phase: Phase,
    pub tool: String,
    pub client: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board_id: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub node_ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub edge_ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub ops: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    /// query_run only: the statement or path, so the webview can find the query node that holds it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Tools that act on boards or data and so move the agent on the board.
pub fn shows(tool: &str) -> bool {
    !matches!(tool, "__hook" | "project_info" | "board_reference")
}

fn string(args: &Value, key: &str, max: usize) -> Option<String> {
    args.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(|s| s.chars().take(max).collect())
}

fn push(list: &mut Vec<String>, v: Option<&Value>) {
    if let Some(s) = v.and_then(Value::as_str) {
        if list.len() < MAX_IDS && !s.is_empty() && !list.iter().any(|x| x == s) {
            list.push(s.chars().take(128).collect());
        }
    }
}

pub fn start(id: u64, call: &Call) -> Option<Presence> {
    if !shows(&call.tool) {
        return None;
    }
    let a = &call.args;
    let mut p = Presence {
        id,
        phase: Phase::Start,
        tool: call.tool.clone(),
        client: call.client.clone(),
        board_id: string(a, "boardId", 128),
        node_ids: Vec::new(),
        edge_ids: Vec::new(),
        ops: Vec::new(),
        connection_id: string(a, "connectionId", 128),
        text: None,
        note: None,
        region: None,
        ok: None,
        error: None,
    };
    push(&mut p.node_ids, a.get("nodeId"));
    if let Some(ids) = a.get("nodeIds").and_then(Value::as_array) {
        for v in ids {
            push(&mut p.node_ids, Some(v));
        }
    }
    if let Some(ops) = a.get("ops").and_then(Value::as_array) {
        for op in ops {
            let kind = op.get("op").and_then(Value::as_str).unwrap_or("");
            if p.ops.len() < 200 {
                p.ops.push(kind.chars().take(32).collect());
            }
            match kind {
                "remove_edge" => push(&mut p.edge_ids, op.get("id")),
                "update_node" | "remove_node" => push(&mut p.node_ids, op.get("id")),
                "add_edge" => {
                    push(&mut p.node_ids, op.get("from"));
                    push(&mut p.node_ids, op.get("to"));
                }
                _ => {}
            }
        }
    }
    if call.tool == "query_run" {
        p.text = string(a, "statement", MAX_TEXT).or_else(|| string(a, "path", MAX_TEXT));
    }
    if call.tool == "board_focus" {
        p.note = string(a, "note", MAX_NOTE);
        p.region = a.get("region").filter(|r| r.is_object()).cloned();
    }
    Some(p)
}

pub fn end(start: &Presence, reply: &Reply) -> Presence {
    let error = reply.pointer("/error/code").and_then(Value::as_str).map(str::to_string);
    Presence {
        phase: Phase::End,
        ok: Some(error.is_none()),
        error,
        text: None,
        note: None,
        region: None,
        ops: Vec::new(),
        ..start.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(tool: &str, args: Value) -> Call {
        Call { tool: tool.into(), args, client: "claude-code".into(), cwd: None }
    }

    #[test]
    fn patches_name_the_nodes_and_edges_they_touch() {
        let c = call(
            "board_patch",
            json!({ "boardId": "b_1", "ifMatch": "r", "ops": [
                { "op": "update_node", "id": "n_a", "w": 400 },
                { "op": "add_edge", "from": "n_a", "to": "v" },
                { "op": "remove_edge", "id": "e_1" },
                { "op": "add_query", "connectionId": "c", "statement": "select 1" }
            ]}),
        );
        let p = start(7, &c).unwrap();
        assert_eq!(p.board_id.as_deref(), Some("b_1"));
        assert_eq!(p.node_ids, ["n_a", "v"]);
        assert_eq!(p.edge_ids, ["e_1"]);
        assert_eq!(p.ops, ["update_node", "add_edge", "remove_edge", "add_query"]);
        assert_eq!(p.text, None, "patch statements stay in the call");
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["phase"], "start");
        assert_eq!(v["nodeIds"], json!(["n_a", "v"]));
    }

    #[test]
    fn reads_carry_their_target_and_end_reports_the_outcome() {
        let p = start(1, &call("live_node_read", json!({ "boardId": "b", "nodeId": "n_q" }))).unwrap();
        assert_eq!(p.node_ids, ["n_q"]);
        let e = end(&p, &json!({ "error": { "code": "node_not_found", "message": "x" } }));
        assert_eq!((e.phase, e.ok, e.error.as_deref()), (Phase::End, Some(false), Some("node_not_found")));
        let ok = end(&p, &json!({ "ok": {} }));
        assert_eq!(ok.ok, Some(true));

        let q = start(2, &call("query_run", json!({ "connectionId": "c_1", "statement": "select 2" }))).unwrap();
        assert_eq!((q.connection_id.as_deref(), q.text.as_deref()), (Some("c_1"), Some("select 2")));
        assert_eq!(end(&q, &json!({ "ok": {} })).text, None);
    }

    #[test]
    fn focus_keeps_a_short_note_and_internal_calls_show_nothing() {
        let long = "x".repeat(500);
        let p = start(3, &call("board_focus", json!({ "boardId": "b", "nodeIds": ["n_1", "n_2"], "note": long }))).unwrap();
        assert_eq!(p.node_ids, ["n_1", "n_2"]);
        assert_eq!(p.note.unwrap().len(), MAX_NOTE);
        assert!(start(4, &call("__hook", json!({}))).is_none());
        assert!(start(5, &call("project_info", json!({}))).is_none());
    }
}
