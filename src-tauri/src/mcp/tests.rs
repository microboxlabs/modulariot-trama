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
            "discovery_guide",
            "board_list",
            "board_get",
            "board_create",
            "board_open",
            "board_patch",
            "board_delete",
            "live_node_read",
            "board_snapshot",
            "board_focus",
            "board_export",
            "story_get",
            "story_export",
            "board_share_status",
            "connection_types",
            "credential_list",
            "connection_list",
            "connection_create",
            "connection_test",
            "connection_open",
            "operation_list",
            "operation_save",
            "operation_run",
            "query_run",
            "connection_schema",
            "prep_file_profile",
            "prep_load_file",
            "prep_run",
            "prep_status",
            "prep_rows",
            "prep_profile",
            "prep_tables",
            "recipe_list",
            "recipe_install"
        ]
    );
    let delete = tools.iter().find(|tool| tool.name == "board_delete").unwrap();
    assert_eq!(delete.annotations.as_ref().unwrap().destructive_hint, Some(true));
    let res = client
        .read_resource(ReadResourceRequestParams::new("trama://reference"))
        .await
        .unwrap();
    let text = serde_json::to_string(&res).unwrap();
    assert!(text.contains("Coordinates and sizing") && text.contains("Live nodes") && text.contains("## Data preparation"));
}

#[tokio::test]
async fn answers_the_reference_without_the_app() {
    let client = connect(|_| channel::error("trama_not_running", "closed")).await;
    let r = client.call_tool(CallToolRequestParams::new("board_reference")).await.unwrap();
    assert_ne!(r.is_error, Some(true));
    assert!(matches!(&r.content[0], ContentBlock::Text(t) if t.text.contains("board_patch")));
}

fn text_of(r: &rmcp::model::CallToolResult) -> String {
    match &r.content[0] {
        ContentBlock::Text(t) => t.text.clone(),
        other => panic!("expected text, got {other:?}"),
    }
}

async fn guide(client: &rmcp::service::RunningService<rmcp::RoleClient, ()>, a: Value) -> rmcp::model::CallToolResult {
    client
        .call_tool(CallToolRequestParams::new("discovery_guide").with_arguments(args(a)))
        .await
        .unwrap()
}

#[tokio::test]
async fn answers_the_discovery_guide_without_the_app() {
    let client = connect(|_| panic!("must not forward")).await;
    let conduct = guide(&client, json!({})).await;
    assert_ne!(conduct.is_error, Some(true));
    assert!(text_of(&conduct).contains("## Conduct") && text_of(&conduct).contains("## Plan board"));

    let method = guide(&client, json!({ "method": "material-flow" })).await;
    assert_ne!(method.is_error, Some(true));
    assert!(text_of(&method).starts_with("# Method: material flow"));

    let unknown = guide(&client, json!({ "method": "astrology" })).await;
    assert_eq!(unknown.is_error, Some(true));
    let error = &unknown.structured_content.unwrap()["error"];
    assert_eq!(error["code"], "invalid_arguments");
    assert!(error["message"].as_str().unwrap().contains("material-flow"));
    assert_eq!(error["methods"], json!(["material-flow", "financial-flow", "data-preparation", "recipes"]));

    let recipes = guide(&client, json!({ "method": "recipes" })).await;
    assert!(text_of(&recipes).starts_with("# Method: recipes"));

    let financial = guide(&client, json!({ "method": "financial-flow" })).await;
    assert!(text_of(&financial).starts_with("# Method: financial flow"));

    let prep = guide(&client, json!({ "method": "data-preparation" })).await;
    assert!(text_of(&prep).starts_with("# Method: data preparation"));
    let res = client
        .read_resource(ReadResourceRequestParams::new("trama://discovery/data-preparation"))
        .await
        .unwrap();
    assert!(serde_json::to_string(&res).unwrap().contains("Method: data preparation"));
    let listed = client.list_all_resources().await.unwrap();
    assert!(listed.iter().any(|r| r.uri == "trama://discovery/data-preparation"));

    let res = client
        .read_resource(ReadResourceRequestParams::new("trama://discovery/material-flow"))
        .await
        .unwrap();
    assert!(serde_json::to_string(&res).unwrap().contains("Method: material flow"));
}

#[tokio::test]
async fn every_method_the_guide_names_resolves() {
    let section = super::tools::DISCOVERY.split("## Methods").nth(1).expect("Methods section");
    let names: Vec<&str> = section
        .lines()
        .filter_map(|l| l.strip_prefix("| `")?.split('`').next())
        .collect();
    assert!(!names.is_empty());
    let client = connect(|_| panic!("must not forward")).await;
    for name in &names {
        let r = guide(&client, json!({ "method": name })).await;
        assert_ne!(r.is_error, Some(true), "{name}");
    }
    let listed: Vec<&str> = super::tools::METHODS.iter().map(|(n, _)| *n).collect();
    assert_eq!(names, listed);
}

#[tokio::test]
async fn connection_open_goes_to_the_window_and_unknown_ids_come_back_as_errors() {
    let client = connect(|call| {
        assert_eq!(call.tool, "connection_open");
        match call.args["connectionId"].as_str() {
            Some("c1") => json!({ "ok": { "connectionId": "c1", "opened": "credential", "hasCredential": false } }),
            _ => channel::error("connection_not_found", "No connection has that id. Call connection_list."),
        }
    })
    .await;
    let tools = client.list_all_tools().await.unwrap();
    let schema = serde_json::to_value(&tools.iter().find(|t| t.name == "connection_open").unwrap().input_schema).unwrap();
    assert_eq!(schema["required"], json!(["connectionId"]));
    assert_eq!(schema["properties"]["focus"]["enum"], json!(["credential", "details"]));
    assert_eq!(schema["additionalProperties"], json!(false));

    let open = |id: &str| CallToolRequestParams::new("connection_open").with_arguments(args(json!({ "connectionId": id, "focus": "credential" })));
    let r = client.call_tool(open("c1")).await.unwrap();
    assert_eq!(r.structured_content.unwrap()["opened"], "credential");
    let missing = client.call_tool(open("nope")).await.unwrap();
    assert_eq!(missing.is_error, Some(true));
    assert_eq!(missing.structured_content.unwrap()["error"]["code"], "connection_not_found");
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

#[tokio::test]
async fn calls_emit_start_before_and_end_after_the_work() {
    use super::host::traced;
    use super::presence::{self, Phase};
    let log = Arc::new(Mutex::new(Vec::<String>::new()));
    let call = Call { tool: "board_patch".into(), args: json!({ "boardId": "b", "ops": [{ "op": "remove_node", "id": "n_1" }] }), client: "codex".into(), cwd: None };
    let (l1, l2) = (log.clone(), log.clone());
    let notify = move |p: &presence::Presence| {
        let phase = if p.phase == Phase::Start { "start" } else { "end" };
        l1.lock().unwrap().push(format!("{phase}:{}:{}:{:?}", p.tool, p.node_ids.join(","), p.ok));
    };
    let reply = traced(presence::start(9, &call), notify, async move {
        l2.lock().unwrap().push("run".into());
        json!({ "ok": { "revision": "r2" } })
    })
    .await;
    assert_eq!(reply["ok"]["revision"], "r2");
    assert_eq!(*log.lock().unwrap(), ["start:board_patch:n_1:None", "run", "end:board_patch:n_1:Some(true)"]);

    let quiet = Call { tool: "__hook".into(), args: json!({}), client: "hook".into(), cwd: None };
    let log2 = Arc::new(Mutex::new(0));
    let l3 = log2.clone();
    traced(presence::start(10, &quiet), move |_| *l3.lock().unwrap() += 1, async { json!({ "ok": true }) }).await;
    assert_eq!(*log2.lock().unwrap(), 0);
}

#[tokio::test]
async fn exports_go_to_the_window_with_strict_schemas() {
    let seen = Arc::new(Mutex::new(Vec::<Call>::new()));
    let s = seen.clone();
    let client = connect(move |call| {
        s.lock().unwrap().push(call.clone());
        json!({ "ok": { "path": "/p/exportaciones/Ventas.png", "format": "png", "width": 1200, "height": 800 } })
    })
    .await;
    let tools = client.list_all_tools().await.unwrap();
    let schema = |name: &str| serde_json::to_value(&tools.iter().find(|t| t.name == name).unwrap().input_schema).unwrap();
    let export = schema("board_export");
    assert_eq!(export["required"], json!(["format"]));
    assert_eq!(export["properties"]["scale"]["enum"], json!([1, 2, 4]));
    assert_eq!(export["additionalProperties"], json!(false));
    let story = schema("story_export");
    assert_eq!(story["required"], json!(["format", "story"]));
    assert_eq!(story["properties"]["story"]["additionalProperties"], json!(false));
    assert_eq!(story["properties"]["story"]["properties"]["sections"]["items"]["properties"]["kind"]["enum"][1], "finding");
    assert_eq!(schema("story_get").get("required"), None);

    let r = client
        .call_tool(CallToolRequestParams::new("board_export").with_arguments(args(json!({ "format": "png", "scale": 2 }))))
        .await
        .unwrap();
    assert_eq!(r.structured_content.unwrap()["path"], "/p/exportaciones/Ventas.png");
    let story_call = CallToolRequestParams::new("story_export").with_arguments(args(json!({ "format": "page", "story": { "title": "T", "sections": [] } })));
    client.call_tool(story_call).await.unwrap();
    let calls = seen.lock().unwrap();
    assert_eq!(calls[0].tool, "board_export");
    assert_eq!(calls[0].args, json!({ "format": "png", "scale": 2 }));
    assert_eq!(calls[1].args["story"]["title"], "T");
}

#[tokio::test]
async fn board_patch_adds_source_step_and_table_nodes_with_their_specs() {
    let client = connect(|_| panic!("must not forward")).await;
    let tools = client.list_all_tools().await.unwrap();
    let schema = serde_json::to_value(&tools.iter().find(|t| t.name == "board_patch").unwrap().input_schema).unwrap();
    let ops = schema["properties"]["ops"]["items"]["oneOf"].as_array().unwrap();
    let add = |kind: &str| ops.iter().find(|o| o["properties"]["kind"]["const"] == kind).unwrap_or_else(|| panic!("no add_node for {kind}"));
    for kind in ["source", "step", "table"] {
        let op = add(kind);
        assert_eq!(op["required"], json!(["op", "kind", "x", "y", "spec"]), "{kind}");
        assert_eq!(op["properties"]["spec"]["properties"]["name"]["pattern"], "^[a-z][a-z0-9_]{0,62}$", "{kind}");
        assert_eq!(op["properties"]["spec"]["additionalProperties"], json!(false), "{kind}");
    }
    assert_eq!(add("source")["properties"]["spec"]["required"], json!(["name", "title", "origin"]));
    assert_eq!(add("step")["properties"]["spec"]["properties"]["language"]["enum"], json!(["sql", "python"]));
    assert_eq!(add("table")["properties"]["spec"]["required"], json!(["name", "description"]));
    let update = ops.iter().find(|o| o["properties"]["op"]["const"] == "update_node").unwrap();
    assert_eq!(update["properties"]["spec"]["type"], "object");
}

#[tokio::test]
async fn prep_tools_go_to_the_window_with_strict_schemas() {
    let seen = Arc::new(Mutex::new(None));
    let s = seen.clone();
    let client = connect(move |call| {
        *s.lock().unwrap() = Some(call);
        json!({ "ok": { "runId": "r1" } })
    })
    .await;
    let tools = client.list_all_tools().await.unwrap();
    for name in ["prep_file_profile", "prep_load_file", "prep_run", "prep_status", "prep_rows", "prep_profile", "prep_tables"] {
        let tool = tools.iter().find(|t| t.name == name).unwrap();
        let schema = serde_json::to_value(&tool.input_schema).unwrap();
        assert_eq!(schema["additionalProperties"], json!(false), "{name}");
        assert_eq!(tool.annotations.as_ref().unwrap().read_only_hint, Some(!matches!(name, "prep_load_file" | "prep_run")), "{name}");
    }
    assert!(tools.iter().all(|t| t.name != "prep_approve"));
    let rows = serde_json::to_value(&tools.iter().find(|t| t.name == "prep_rows").unwrap().input_schema).unwrap();
    assert_eq!(rows["properties"]["limit"]["maximum"], 200);
    let profile = serde_json::to_value(&tools.iter().find(|t| t.name == "prep_file_profile").unwrap().input_schema).unwrap();
    assert_eq!(profile["properties"]["options"]["properties"]["headerRow"]["minimum"], 1);
    let r = client
        .call_tool(CallToolRequestParams::new("prep_run").with_arguments(args(json!({ "boardId": "b_1", "nodes": ["n_2"] }))))
        .await
        .unwrap();
    assert_eq!(r.structured_content, Some(json!({ "runId": "r1" })));
    let call = seen.lock().unwrap().clone().unwrap();
    assert_eq!((call.tool.as_str(), call.args.clone()), ("prep_run", json!({ "boardId": "b_1", "nodes": ["n_2"] })));
}

#[tokio::test]
async fn recipe_tools_go_to_the_window() {
    let seen = Arc::new(Mutex::new(None));
    let s = seen.clone();
    let client = connect(move |call| {
        *s.lock().unwrap() = Some(call);
        json!({ "ok": { "installed": { "recipeId": "cobranza-demo" }, "runId": "r1" } })
    })
    .await;
    let tools = client.list_all_tools().await.unwrap();
    for (name, read_only) in [("recipe_list", true), ("recipe_install", false)] {
        let tool = tools.iter().find(|t| t.name == name).unwrap();
        assert_eq!(serde_json::to_value(&tool.input_schema).unwrap()["additionalProperties"], json!(false), "{name}");
        assert_eq!(tool.annotations.as_ref().unwrap().read_only_hint, Some(read_only), "{name}");
    }
    let install = json!({ "recipeId": "cobranza-demo", "connections": { "erp": "c1" }, "parameters": { "desde": "2026-03-01" } });
    let r = client.call_tool(CallToolRequestParams::new("recipe_install").with_arguments(args(install.clone()))).await.unwrap();
    assert_eq!(r.structured_content.unwrap()["runId"], "r1");
    let call = seen.lock().unwrap().clone().unwrap();
    assert_eq!((call.tool.as_str(), call.args.clone()), ("recipe_install", install));
}
