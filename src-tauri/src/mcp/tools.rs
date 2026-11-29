use rmcp::model::{JsonObject, Tool, ToolAnnotations};
use serde_json::{json, Value};

pub const REFERENCE: &str = include_str!("reference.md");
pub const REFERENCE_URI: &str = "trama://reference";

pub const INSTRUCTIONS: &str = "Trama is the person's live board app. Everything you do with these tools appears in their Trama window as you do it. Read board_reference (or the trama://reference resource) once before editing. Edit in small board_patch steps so the person can follow and undo each one.";

const BOARD_ID: &str = "Board id, as returned by board_list or board_create (for example \"b_1a2b3c4d5e6f\").";

fn schema(v: Value) -> JsonObject {
    match v {
        Value::Object(map) => map,
        _ => unreachable!("tool schemas are objects"),
    }
}

fn tool(name: &'static str, description: &'static str, input: Value, read_only: bool) -> Tool {
    Tool::new(name, description, schema(input)).with_annotations(
        ToolAnnotations::new()
            .read_only(read_only)
            .destructive(false)
            .open_world(false),
    )
}

fn view_schema() -> Value {
    json!({
        "type": "object",
        "description": "How the node shows its query. kind timeseries: spec {time, value, series?, label?, unit?}. kind indicator: spec {value, time?, label?, unit?, sparkline?, decimals?}. time, value and series are column names. See board_reference.",
        "properties": {
            "kind": { "enum": ["timeseries", "indicator"] },
            "spec": { "type": "object" }
        },
        "additionalProperties": false
    })
}

fn op_schema() -> Value {
    let num = |d: &str| json!({ "type": "number", "description": d });
    json!({
        "oneOf": [
            {
                "type": "object",
                "description": "Add a note. Omitted w/h use the default 220 x 140.",
                "properties": {
                    "op": { "const": "add_node" },
                    "ref": { "type": "string", "description": "Optional name for this new node, usable as from/to/id by later operations in the same patch. The created id is returned under this name." },
                    "kind": { "const": "note" },
                    "x": num("Left edge in world units."),
                    "y": num("Top edge in world units."),
                    "w": num("Width, 96 to 4000."),
                    "h": num("Height, 64 to 4000."),
                    "text": { "type": "string", "description": "Plain text of the note (newlines allowed, max 20000 characters)." }
                },
                "required": ["op", "x", "y", "text"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Add a live node that shows a query of this board through a view kind. Omitted w/h use the kind's default size.",
                "properties": {
                    "op": { "const": "add_node" },
                    "ref": { "type": "string", "description": "Optional name for this new node." },
                    "kind": { "const": "live" },
                    "x": num("Left edge in world units."),
                    "y": num("Top edge in world units."),
                    "w": num("Width, 96 to 4000."),
                    "h": num("Height, 64 to 4000."),
                    "queryId": { "type": "string", "description": "Query id, or the ref of an add_query earlier in this patch." },
                    "view": view_schema()
                },
                "required": ["op", "kind", "x", "y", "queryId", "view"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Change position, size or text of an existing node; for a live node also its query or view. Only the given fields change. A view with another kind keeps the fields both kinds share.",
                "properties": {
                    "op": { "const": "update_node" },
                    "id": { "type": "string", "description": "Node id or a ref added earlier in this patch." },
                    "x": num("New left edge."),
                    "y": num("New top edge."),
                    "w": num("New width, 96 to 4000."),
                    "h": num("New height, 64 to 4000."),
                    "text": { "type": "string", "description": "New text (notes only)." },
                    "queryId": { "type": "string", "description": "Live nodes: another query id or ref." },
                    "view": view_schema()
                },
                "required": ["op", "id"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Remove a node and every edge attached to it.",
                "properties": {
                    "op": { "const": "remove_node" },
                    "id": { "type": "string", "description": "Node id." }
                },
                "required": ["op", "id"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Draw a directed arrow from one node to another.",
                "properties": {
                    "op": { "const": "add_edge" },
                    "ref": { "type": "string", "description": "Optional name for the new edge; its id is returned under this name." },
                    "from": { "type": "string", "description": "Source node id or ref." },
                    "to": { "type": "string", "description": "Target node id or ref." }
                },
                "required": ["op", "from", "to"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Remove an edge.",
                "properties": {
                    "op": { "const": "remove_edge" },
                    "id": { "type": "string", "description": "Edge id." }
                },
                "required": ["op", "id"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Add a query: a stored operation by reference, run on a schedule while a node showing it is on screen. Several live nodes can share one query.",
                "properties": {
                    "op": { "const": "add_query" },
                    "ref": { "type": "string", "description": "Optional name, usable as queryId by later operations in this patch." },
                    "connectionId": { "type": "string", "description": "From connection_list." },
                    "operationId": { "type": "string", "description": "From operation_list." },
                    "parameters": { "type": "object", "description": "Values of the operation's declared parameters by name; const parameters may not be given." },
                    "everySeconds": { "type": "integer", "minimum": 10, "maximum": 86400, "description": "Refresh interval. Default 30." }
                },
                "required": ["op", "connectionId", "operationId"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Change a query's parameters (replaced as a whole) or interval. Every node showing it changes.",
                "properties": {
                    "op": { "const": "update_query" },
                    "id": { "type": "string", "description": "Query id or ref." },
                    "parameters": { "type": "object" },
                    "everySeconds": { "type": "integer", "minimum": 10, "maximum": 86400 }
                },
                "required": ["op", "id"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Remove a query no node shows. Removing a node removes its query when no other node shows it.",
                "properties": {
                    "op": { "const": "remove_query" },
                    "id": { "type": "string", "description": "Query id." }
                },
                "required": ["op", "id"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Rename the board.",
                "properties": {
                    "op": { "const": "set_title" },
                    "title": { "type": "string", "description": "New title, 1 to 200 characters." }
                },
                "required": ["op", "title"],
                "additionalProperties": false
            }
        ]
    })
}

pub fn all() -> Vec<Tool> {
    vec![
        tool(
            "board_reference",
            "Read this first. Explains the board document format, the node kinds that exist, the coordinate system, sizing and layout rules, the editing workflow and the error codes. Same text as the trama://reference resource.",
            json!({ "type": "object", "properties": {}, "additionalProperties": false }),
            true,
        ),
        tool(
            "board_list",
            "List the person's boards (id, title, node count, last update), most recent first. Also tells which board is open in the window.",
            json!({ "type": "object", "properties": {}, "additionalProperties": false }),
            true,
        ),
        tool(
            "board_get",
            "Read a whole board: title, nodes, edges, and its current revision. Pass that revision as ifMatch to board_patch.",
            json!({
                "type": "object",
                "properties": { "boardId": { "type": "string", "description": BOARD_ID } },
                "required": ["boardId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "board_create",
            "Create a new, empty board and show it in the Trama window. Returns its id and revision.",
            json!({
                "type": "object",
                "properties": { "title": { "type": "string", "description": "Board title, 1 to 200 characters." } },
                "required": ["title"],
                "additionalProperties": false
            }),
            false,
        ),
        tool(
            "board_open",
            "Show a board in the Trama window so the person can watch you work on it.",
            json!({
                "type": "object",
                "properties": { "boardId": { "type": "string", "description": BOARD_ID } },
                "required": ["boardId"],
                "additionalProperties": false
            }),
            false,
        ),
        tool(
            "board_patch",
            "Apply a list of operations to a board as one step (one undo entry for the person). All operations are validated first; if any is invalid nothing is applied and the error lists the problems by operation index. Fails with revision_conflict if the board changed since ifMatch. Returns the new revision and the ids created for each ref.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "ifMatch": { "type": "string", "description": "The revision you last read (from board_get, board_create or a previous board_patch)." },
                    "summary": { "type": "string", "description": "Short description of this step in the person's language, shown in the window and in undo (for example \"Añadí la columna de riesgos\")." },
                    "ops": { "type": "array", "minItems": 1, "maxItems": 200, "items": op_schema() }
                },
                "required": ["boardId", "ifMatch", "ops"],
                "additionalProperties": false
            }),
            false,
        ),
        Tool::new(
            "board_delete",
            "Permanently delete one board from the open project when the person explicitly asks. Read it with board_get first and pass its revision as ifMatch.",
            schema(json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "ifMatch": { "type": "string", "description": "The revision from board_get." }
                },
                "required": ["boardId", "ifMatch"],
                "additionalProperties": false
            })),
        ).with_annotations(ToolAnnotations::new().read_only(false).destructive(true).open_world(false)),
        tool(
            "live_node_read",
            "Read what a live node shows now: a one-line summary, its state (cargando, vivo, atrasado, sin_conexion, error, falta_credencial), the time of the reading, the error if any, and the last rows of the reading (default 50, max 500) with truncated true when rows were left out. Uses the cached reading when the board is not open.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "nodeId": { "type": "string", "description": "Id of a live node from board_get." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Rows to return, the latest ones. Default 50." }
                },
                "required": ["boardId", "nodeId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "board_snapshot",
            "Render a board (or a region of it) to a PNG image so you can check your layout. Returns the image and the world rectangle it shows.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "region": {
                        "type": "object",
                        "description": "World rectangle to render. Defaults to the bounds of all nodes.",
                        "properties": {
                            "x": { "type": "number" }, "y": { "type": "number" },
                            "w": { "type": "number" }, "h": { "type": "number" }
                        },
                        "required": ["x", "y", "w", "h"],
                        "additionalProperties": false
                    },
                    "maxSize": { "type": "integer", "minimum": 256, "maximum": 2048, "description": "Longest side of the image in pixels. Default 1400." }
                },
                "required": ["boardId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "connection_types",
            "List the connection types Trama knows: id, label, available (false for types coming later), fields with type, required and default, accepted credential kinds, how it is tested and its operation kind (HTTP_GET or SQL). Also lists credential kinds and their fields, secret fields marked.",
            json!({ "type": "object", "properties": {}, "additionalProperties": false }),
            true,
        ),
        tool(
            "credential_list",
            "List the person's stored credentials: ref, name, kind, status (active, untested, failing), origin (local or remote), the names of the connections using it and when it was last used. Never includes secrets or previews of them.",
            json!({ "type": "object", "properties": {}, "additionalProperties": false }),
            true,
        ),
        tool(
            "connection_list",
            "List the person's data connections: id, name, type, target (URL without query string, host:port/database or file path), settings, status (active, untested, failing, missing_credential), origin, the credential it uses (ref, name, kind), use count, last use, last test and the last error with its stage. Never includes secrets.",
            json!({ "type": "object", "properties": {}, "additionalProperties": false }),
            true,
        ),
        tool(
            "connection_create",
            "Create a data connection without a secret. Link an existing credential with credentialRef (from credential_list); otherwise a connection that needs one stays missing_credential until the person picks or creates it in Trama › Conexiones. Never ask the person for a secret in chat; no tool accepts one. SQLite connections are added by the person only.",
            json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Display name, for example \"Flota\"." },
                    "type": { "enum": ["POSTGREST", "POSTGRESQL", "MYSQL", "MARIADB", "BIGQUERY"], "description": "See connection_types." },
                    "target": { "type": "string", "description": "POSTGREST: https base URL without user:password@ or query string. BIGQUERY: project.dataset. Not used by database types." },
                    "settings": {
                        "type": "object",
                        "description": "Database types: host, port (default 5432 or 3306), database (required for POSTGRESQL), tls and caCert. tls is the engine's mode: POSTGRESQL disable, allow, prefer, require, verify-ca or verify-full (default); MYSQL and MARIADB disabled, preferred, required, verify-ca or verify-identity (default). disable, allow, prefer, disabled and preferred can send the password unencrypted to a remote host. caCert is an absolute path to a PEM file of CA certificates for the verify modes.",
                        "properties": {
                            "host": { "type": "string" },
                            "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                            "database": { "type": "string" },
                            "tls": { "enum": ["disable", "allow", "prefer", "require", "verify-ca", "verify-full", "disabled", "preferred", "required", "verify-identity"] },
                            "caCert": { "type": "string" }
                        },
                        "additionalProperties": false
                    },
                    "description": { "type": "string" },
                    "credentialRef": { "type": "string", "description": "Ref of an existing credential of a kind the type accepts." },
                    "needsCredential": { "type": "boolean", "description": "POSTGREST only: false for a public target. Default true." }
                },
                "required": ["name", "type"],
                "additionalProperties": false
            }),
            false,
        ),
        tool(
            "connection_test",
            "Check the connection with its stored credential: HTTP types get one GET, database types connect and run SELECT 1 read-only. Returns success, the stage that failed (dns, tcp, tls, auth, http, query, config, credential), HTTP status or engine code, and a short message. A response body is never returned.",
            json!({
                "type": "object",
                "properties": { "id": { "type": "string", "description": "Connection id from connection_list." } },
                "required": ["id"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "operation_list",
            "List the stored operations of a connection: id, name, kind (HTTP_GET or SQL), path or statement, declared parameters (name, type, required, const), isolation and isActive. A saved query names one with {connectionId, operationId, parameters}.",
            json!({
                "type": "object",
                "properties": { "connectionId": { "type": "string", "description": "Connection id from connection_list." } },
                "required": ["connectionId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "operation_save",
            "Create or replace a read-only operation under a connection. POSTGREST connections take HTTP_GET with a path; POSTGRESQL, MYSQL, MARIADB and SQLITE take SQL with one statement whose parameters bind in declaration order ($1, $2 for PostgreSQL; ? for MySQL, MariaDB and SQLite). Without id it is created with a new id. The request uses the connection's stored credential; no argument takes a secret.",
            json!({
                "type": "object",
                "properties": {
                    "connectionId": { "type": "string" },
                    "id": { "type": "string", "description": "1 to 128 of letters, digits, _ . -, for example \"trips-by-day\"." },
                    "name": { "type": "string", "description": "Display name." },
                    "kind": { "enum": ["HTTP_GET", "SQL"], "description": "Default: the connection type's operation kind." },
                    "description": { "type": "string" },
                    "isActive": { "type": "boolean", "description": "Default true." },
                    "path": { "type": "string", "description": "HTTP_GET: relative to the connection URL, for example \"rpc/trips_by_day\" or \"trips\". No .., ? or #." },
                    "statement": { "type": "string", "description": "SQL: one read-only statement, for example \"select id, plate from trips where day = $1::date\". Writes are refused by the database." },
                    "parameters": {
                        "type": "array",
                        "maxItems": 100,
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string", "description": "[A-Za-z_][A-Za-z0-9_]*. HTTP_GET sends it as a query parameter." },
                                "type": { "enum": ["string", "number", "boolean"] },
                                "required": { "type": "boolean" },
                                "const": { "description": "Fixed value, always sent; a run cannot change it." }
                            },
                            "required": ["name", "type"],
                            "additionalProperties": false
                        }
                    },
                    "isolation": {
                        "description": "Default {\"credentialScoped\": true}. HTTP_GET only: {\"tenantParameter\": \"p_org\"} to send the tenant id in that query parameter.",
                        "type": "object",
                        "properties": { "credentialScoped": { "const": true }, "tenantParameter": { "type": "string" } },
                        "additionalProperties": false
                    }
                },
                "required": ["connectionId", "name"],
                "additionalProperties": false
            }),
            false,
        ),
        tool(
            "operation_run",
            "Run a stored operation with parameter values and return {columns, rows, rowCount, truncated}. Returns at most limit rows (default 50, max 500); truncated is true when the operation returned more. Limits: 20 s, 5,000 rows, 2 MiB, 100 columns, flat values only. The run is recorded under your app's name and the board, when given.",
            json!({
                "type": "object",
                "properties": {
                    "connectionId": { "type": "string" },
                    "operationId": { "type": "string" },
                    "parameters": { "type": "object", "description": "Values of declared parameters by name. Parameters with const may be omitted." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500 },
                    "boardId": { "type": "string", "description": "The board the result is for, recorded in the connection's activity." }
                },
                "required": ["connectionId", "operationId"],
                "additionalProperties": false
            }),
            true,
        ),
    ]
}

/// Tools answered by the bridge itself, without the app.
pub fn is_local(name: &str) -> bool {
    name == "board_reference"
}

pub fn known(name: &str) -> bool {
    all().iter().any(|t| t.name == name)
}
