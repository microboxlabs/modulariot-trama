//! `trama mcp`: the stdio MCP server that AI apps launch. It answers
//! initialize, tools/list and the reference itself, and forwards every board
//! tool call to the running Trama window over the loopback channel.

use super::channel::{self, Call, Reply};
use super::tools;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation, ListResourcesResult,
    ListToolsResult, PaginatedRequestParams, ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult,
    Resource, ResourceContents, ServerCapabilities, ServerConfig,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer, ServerHandler, ServiceExt};
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

type Forward = Arc<dyn Fn(Call) -> Pin<Box<dyn Future<Output = Reply> + Send>> + Send + Sync>;

#[derive(Clone)]
pub struct Bridge {
    forward: Forward,
}

impl Bridge {
    pub fn to_app() -> Self {
        Self::with_forward(Arc::new(|call| Box::pin(channel::send(call))))
    }

    pub fn with_forward(forward: Forward) -> Self {
        Self { forward }
    }
}

pub fn result(tool: &str, reply: Reply) -> CallToolResult {
    if reply.get("error").is_some() {
        return CallToolResult::structured_error(reply);
    }
    let ok = reply.get("ok").cloned().unwrap_or(Value::Null);
    if tool == "board_snapshot" {
        if let Some(data) = ok.get("image").and_then(Value::as_str) {
            let mut meta = ok.clone();
            if let Some(m) = meta.as_object_mut() {
                m.remove("image");
            }
            return CallToolResult::success(vec![
                ContentBlock::image(data.to_string(), "image/png"),
                ContentBlock::text(meta.to_string()),
            ]);
        }
    }
    CallToolResult::structured(ok)
}

fn discovery_guide(args: Option<&rmcp::model::JsonObject>) -> CallToolResult {
    let invalid = |message: String| {
        let names: Vec<_> = tools::METHODS.iter().map(|(n, _)| *n).collect();
        result("discovery_guide", json!({ "error": { "code": "invalid_arguments", "message": message, "methods": names } }))
    };
    let mut method = None;
    for (key, value) in args.into_iter().flatten() {
        match (key.as_str(), value) {
            ("method", Value::String(s)) => method = Some(s.as_str()),
            ("method", _) => return invalid("method must be a string.".into()),
            (other, _) => return invalid(format!("Unknown argument {other}.")),
        }
    }
    match tools::discovery(method) {
        Ok(text) => CallToolResult::success(vec![ContentBlock::text(text)]),
        Err(message) => invalid(message),
    }
}

fn client_name(context: &RequestContext<RoleServer>) -> String {
    context
        .peer
        .peer_info()
        .map(|p| p.client_info.title.clone().unwrap_or_else(|| p.client_info.name.clone()))
        .unwrap_or_else(|| "AI".into())
}

impl ServerHandler for Bridge {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().enable_resources().build())
            .with_server_info(Implementation::new("trama", env!("CARGO_PKG_VERSION")))
            .with_instructions(tools::INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(tools::all()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let name = request.name.to_string();
        if !tools::known(&name) {
            return Ok(result(&name, channel::error("unknown_tool", &format!("Trama has no tool named {name}."))).into());
        }
        if name == "discovery_guide" {
            return Ok(discovery_guide(request.arguments.as_ref()).into());
        }
        let cwd = std::env::current_dir().ok().map(|d| d.to_string_lossy().into_owned());
        if tools::is_local(&name) {
            let info = Call { tool: "project_info".into(), args: json!({}), client: client_name(&context), cwd: cwd.clone() };
            let reply = (self.forward)(info).await;
            let mut text = tools::reference(&reply);
            if let Some(p) = reply.pointer("/ok/project") {
                let name = p.get("name").and_then(Value::as_str).unwrap_or("");
                let path = p.get("path").and_then(Value::as_str).unwrap_or("");
                text.push_str(&format!("\n## Open project\n\nThe Trama window has the project \"{name}\" open, in the folder `{path}`. Every tool acts on it; boards live in `pizarras/` there and your own files belong in `trabajo/`.\n"));
            }
            return Ok(CallToolResult::success(vec![ContentBlock::text(text)]).into());
        }
        let args = request.arguments.map(Value::Object).unwrap_or_else(|| json!({}));
        let call = Call { tool: name.clone(), args, client: client_name(&context), cwd };
        Ok(result(&name, (self.forward)(call).await).into())
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        let mut resources = vec![
            Resource::new(tools::REFERENCE_URI, "board_reference")
                .with_title("Trama board reference")
                .with_description("Board format, node kinds, coordinates, layout guidance and workflow.")
                .with_mime_type("text/markdown"),
            Resource::new(tools::DISCOVERY_URI, "discovery_guide")
                .with_title("Trama discovery guide")
                .with_description("Rules of the discovery conversation, the plan board and the list of methods.")
                .with_mime_type("text/markdown"),
        ];
        for (name, _) in tools::METHODS {
            resources.push(
                Resource::new(format!("{}/{name}", tools::DISCOVERY_URI), *name)
                    .with_title(format!("Discovery method: {name}"))
                    .with_mime_type("text/markdown"),
            );
        }
        Ok(ListResourcesResult::with_all_items(resources))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        if let Some(text) = tools::discovery_resource(&request.uri) {
            return Ok(ReadResourceResult::new(vec![
                ResourceContents::text(text, request.uri.clone()).with_mime_type("text/markdown")
            ])
            .into());
        }
        if request.uri != tools::REFERENCE_URI {
            return Err(ErrorData::resource_not_found(format!("No resource {}", request.uri), None));
        }
        let cwd = std::env::current_dir().ok().map(|d| d.to_string_lossy().into_owned());
        let reply = (self.forward)(Call { tool: "project_info".into(), args: json!({}), client: client_name(&context), cwd }).await;
        Ok(ReadResourceResult::new(vec![
            ResourceContents::text(tools::reference(&reply), tools::REFERENCE_URI).with_mime_type("text/markdown")
        ])
        .into())
    }
}

pub fn run() -> i32 {
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(_) => return 1,
    };
    rt.block_on(async {
        match Bridge::to_app().serve(rmcp::transport::stdio()).await {
            Ok(service) => {
                let _ = service.waiting().await;
                0
            }
            Err(_) => 1,
        }
    })
}
