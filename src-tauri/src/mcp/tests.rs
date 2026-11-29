use super::bridge::Bridge;
use super::channel::{self, Call};
use rmcp::model::{CallToolRequestParams, ContentBlock, ReadResourceRequestParams};
use rmcp::ServiceExt;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

async fn connect(forward: impl Fn(Call) -> Value + Send + Sync + 'static) -> rmcp::service::RunningService<rmcp::RoleClient, ()> {
    let forward = Arc::new(forward);
    let bridge = Bridge::with_forward(Arc::new(move |call| {
        let reply = forward(call);
        Box::pin(async move { reply })
    }));
    let (server_io, client_io) = tokio::io::duplex(1 << 20);
    tokio::spawn(async move {
        let running = bridge.serve(server_io).await.expect("server starts");
        let _ = running.waiting().await;
    });
    ().serve(client_io).await.expect("client connects")
}

fn args(v: Value) -> rmcp::model::JsonObject {
    v.as_object().unwrap().clone()
}

#[tokio::test]
async fn lists_the_board_tools_and_the_reference_resource() {
    let client = connect(|_| json!({ "ok": {} })).await;
    let tools = client.list_all_tools().await.unwrap();
    let names: Vec<_> = tools.iter().map(|t| t.name.to_string()).collect();
    assert_eq!(
        names,
        [
            "board_reference",
            "board_list",
            "board_get",
            "board_create",
            "board_open",
            "board_patch",
            "board_delete",
            "live_node_read",
            "board_snapshot",
            "connection_types",
            "credential_list",
            "connection_list",
            "connection_create",
            "connection_test",
            "operation_list",
            "operation_save",
            "operation_run",
            "query_run",
            "connection_schema"
        ]
    );
    let delete = tools.iter().find(|tool| tool.name == "board_delete").unwrap();
    assert_eq!(delete.annotations.as_ref().unwrap().destructive_hint, Some(true));
    let res = client
        .read_resource(ReadResourceRequestParams::new("trama://reference"))
        .await
        .unwrap();
    let text = serde_json::to_string(&res).unwrap();
    assert!(text.contains("Coordinates and sizing") && text.contains("Live nodes"));
}

#[tokio::test]
async fn answers_the_reference_without_the_app() {
    let client = connect(|_| channel::error("trama_not_running", "closed")).await;
    let r = client.call_tool(CallToolRequestParams::new("board_reference")).await.unwrap();
    assert_ne!(r.is_error, Some(true));
    assert!(matches!(&r.content[0], ContentBlock::Text(t) if t.text.contains("board_patch")));
}

#[tokio::test]
async fn forwards_calls_with_their_arguments_and_client() {
    let seen = Arc::new(Mutex::new(None));
    let s = seen.clone();
    let client = connect(move |call| {
        *s.lock().unwrap() = Some(call);
        json!({ "ok": { "revision": "r1" } })
    })
    .await;
    let r = client
        .call_tool(CallToolRequestParams::new("board_get").with_arguments(args(json!({ "boardId": "b_1" }))))
        .await
        .unwrap();
    assert_eq!(r.structured_content, Some(json!({ "revision": "r1" })));
    let call = seen.lock().unwrap().clone().unwrap();
    assert_eq!(call.tool, "board_get");
    assert_eq!(call.args, json!({ "boardId": "b_1" }));
    assert!(!call.client.is_empty());
}

#[tokio::test]
async fn app_errors_become_structured_tool_errors() {
    let client = connect(|_| json!({ "error": { "code": "revision_conflict", "message": "changed", "currentRevision": "r9" } })).await;
    let r = client
        .call_tool(CallToolRequestParams::new("board_patch").with_arguments(args(json!({ "boardId": "b", "ifMatch": "r1", "ops": [] }))))
        .await
        .unwrap();
    assert_eq!(r.is_error, Some(true));
    assert_eq!(r.structured_content.unwrap()["error"]["currentRevision"], "r9");
}

#[tokio::test]
async fn unknown_tools_are_rejected_before_reaching_the_app() {
    let client = connect(|_| panic!("must not forward")).await;
    let r = client.call_tool(CallToolRequestParams::new("board_unknown")).await.unwrap();
    assert_eq!(r.is_error, Some(true));
    assert_eq!(r.structured_content.unwrap()["error"]["code"], "unknown_tool");
}

#[tokio::test]
async fn snapshots_come_back_as_png_images() {
    let client = connect(|_| json!({ "ok": { "image": "iVBORw0KGgo=", "width": 10, "height": 8 } })).await;
    let r = client
        .call_tool(CallToolRequestParams::new("board_snapshot").with_arguments(args(json!({ "boardId": "b" }))))
        .await
        .unwrap();
    assert!(matches!(&r.content[0], ContentBlock::Image(i) if i.mime_type == "image/png" && i.data == "iVBORw0KGgo="));
    assert!(matches!(&r.content[1], ContentBlock::Text(t) if t.text.contains("\"width\":10") && !t.text.contains("iVBOR")));
}
