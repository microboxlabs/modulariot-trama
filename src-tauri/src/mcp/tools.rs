use rmcp::model::{JsonObject, Tool, ToolAnnotations};
use serde_json::{json, Value};

pub const REFERENCE: &str = include_str!("reference.md");
/// Appended only when the app has a ModularIoT platform (`project_info` says `platform: true`).
pub const PLATFORM_REFERENCE: &str = include_str!("platform.md");

/// The board reference, with the ModularIoT section when `project_info` reports a platform.
pub fn reference(project_info: &Value) -> String {
    let mut text = REFERENCE.to_string();
    if project_info.pointer("/ok/platform") == Some(&Value::Bool(true)) {
        text.push('\n');
        text.push_str(PLATFORM_REFERENCE);
    }
    text
}
pub const REFERENCE_URI: &str = "trama://reference";

pub const DISCOVERY: &str = include_str!("discovery.md");
pub const DISCOVERY_URI: &str = "trama://discovery";
/// Methods of `discovery_guide`, by name; `trama://discovery/<name>` serves each.
pub const METHODS: &[(&str, &str)] = &[
    ("material-flow", include_str!("methods/material-flow.md")),
    ("financial-flow", include_str!("methods/financial-flow.md")),
    ("data-preparation", include_str!("methods/data-preparation.md")),
    ("recipes", include_str!("methods/recipes.md")),
];

/// The conduct text without a method, the method's text with one.
pub fn discovery(method: Option<&str>) -> Result<&'static str, String> {
    match method {
        None => Ok(DISCOVERY),
        Some(name) => METHODS.iter().find(|(n, _)| *n == name).map(|(_, text)| *text).ok_or_else(|| {
            let names: Vec<_> = METHODS.iter().map(|(n, _)| *n).collect();
            format!("Unknown method {name}. Valid methods: {}.", names.join(", "))
        }),
    }
}

/// Text of a `trama://discovery` resource.
pub fn discovery_resource(uri: &str) -> Option<&'static str> {
    if uri == DISCOVERY_URI {
        return Some(DISCOVERY);
    }
    let name = uri.strip_prefix(DISCOVERY_URI)?.strip_prefix('/')?;
    discovery(Some(name)).ok()
}

pub const INSTRUCTIONS: &str = "Trama is the person's live board app. Everything you do with these tools appears in their Trama window as you do it. When the person asks a question about their data or their operation, or starts a new subject, call discovery_guide before you propose or build anything. Read board_reference (or the trama://reference resource) once before editing. Edit in small board_patch steps so the person can follow and undo each one.";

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
        "description": "How the node shows its query. Each kind takes its own spec: column roles (column names) plus options; board_reference lists the fields and when to use each kind. Unknown spec fields are refused.",
        "properties": {
            "kind": { "enum": ["timeseries", "heatmap", "indicator", "ranking", "beeswarm", "stream", "bars", "scatter", "histogram", "donut", "waffle", "plot", "box", "candle", "arrow", "hexbin", "density", "cells", "horizon", "treemap", "sankey", "graph", "table", "matrix", "map", "timeline"] },
            "spec": { "type": "object" }
        },
        "additionalProperties": false
    })
}

fn filter_schema() -> Value {
    json!({
        "type": "object",
        "description": "Filter nodes: `conditions` (up to 12, all must hold; ops contains, equals, in, range, is, state) and `text` (searches the text columns). Each one given replaces the current one. board_reference lists the condition shapes.",
        "properties": {
            "conditions": { "type": "array", "maxItems": 12, "items": { "type": "object" } },
            "text": { "type": "string", "maxLength": 200 }
        },
        "additionalProperties": false
    })
}

const PREP_NAME: &str = "^[a-z][a-z0-9_]{0,62}$";

fn check_schema() -> Value {
    let columns = json!({ "type": "array", "minItems": 1, "items": { "type": "string" } });
    json!({
        "type": "array",
        "maxItems": 50,
        "description": "Checks on the result; a failed check does not stop the run.",
        "items": {
            "oneOf": [
                { "type": "object", "properties": { "type": { "const": "unique" }, "columns": columns }, "required": ["type", "columns"], "additionalProperties": false },
                { "type": "object", "properties": { "type": { "const": "complete" }, "columns": columns }, "required": ["type", "columns"], "additionalProperties": false },
                { "type": "object", "description": "A SQL expression every row must hold, such as toneladas between 0 and 40; a row where it is empty fails. In a step it may read the inputs by name.", "properties": { "type": { "const": "condition" }, "sql": { "type": "string" }, "says": { "type": "string", "maxLength": 200 } }, "required": ["type", "sql", "says"], "additionalProperties": false }
            ]
        }
    })
}

/// The spec of a source, step or table node; names are unique among the board's prep nodes.
fn prep_spec_schema(kind: &str) -> Value {
    let name = json!({ "type": "string", "pattern": PREP_NAME, "description": "Unique among the prep nodes of the board. A step's SQL reads each input as a view of this name; a table is published under it. Renaming breaks the steps and board queries that use the old name." });
    let title = json!({ "type": "string", "maxLength": 200, "description": "Name shown on the node." });
    let column_type = json!({ "enum": ["text", "number", "integer", "date", "datetime", "boolean"] });
    match kind {
        "source" => json!({
            "type": "object",
            "properties": {
                "name": name,
                "title": title,
                "origin": {
                    "oneOf": [
                        { "type": "object", "description": "A file loaded with prep_load_file or dropped on the node. A changed option takes effect when the file is loaded again (prep_run with reload).", "properties": { "type": { "const": "file" }, "sheet": { "type": "string", "description": "Excel: sheet name. Default the first sheet." }, "headerRow": { "type": "integer", "minimum": 1, "description": "Row of the column names, counted from 1 as a spreadsheet shows it." }, "delimiter": { "type": "string", "description": "CSV: the column separator, 1 to 4 characters. Default: detected." }, "encoding": { "type": "string", "description": "utf-8, utf-16 or latin-1. Default: detected." } }, "required": ["type"], "additionalProperties": false },
                        { "type": "object", "description": "The rows of the query node an edge connects to this source (add_edge from the query node): a SQL connection (PostgreSQL, MySQL, MariaDB, BigQuery, SQLite), at most 5,000,000 rows; past that the source is sample.", "properties": { "type": { "const": "query" } }, "required": ["type"], "additionalProperties": false }
                    ]
                },
                "expects": {
                    "type": "object",
                    "description": "The columns the source should have, before the data exists, with the type the file will have when it arrives (a date in a local format arrives as text).",
                    "properties": {
                        "columns": { "type": "array", "minItems": 1, "items": { "type": "object", "properties": { "name": { "type": "string" }, "type": column_type }, "required": ["name", "type"], "additionalProperties": false } },
                        "note": { "type": "string" }
                    },
                    "required": ["columns"],
                    "additionalProperties": false
                },
                "example": { "type": "object", "description": "At most 50 example rows, used until a file is loaded: one value per expects column, in order; dates YYYY-MM-DD, datetimes YYYY-MM-DD HH:MM:SS, null for empty. Everything computed from them has quality example.", "properties": { "rows": { "type": "array", "maxItems": 50, "items": { "type": "array" } } }, "required": ["rows"], "additionalProperties": false }
            },
            "required": ["name", "title", "origin"],
            "additionalProperties": false
        }),
        "step" => json!({
            "type": "object",
            "properties": {
                "name": name,
                "title": title,
                "technique": { "enum": ["clean", "join", "stack", "group", "compute", "filter", "reshape", "map", "program"], "description": "One technique per step; sets the card's icon and label. program is a Python step." },
                "says": { "type": "string", "maxLength": 200, "description": "One sentence: what the step does." },
                "language": { "enum": ["sql", "python"] },
                "code": { "type": "string", "description": "sql: one SELECT in DuckDB SQL over the inputs, each a view named by the input node's name, at most 100,000 characters. python: a program whose # /// script header pins every dependency with ==; it reads entrada/<input name>.parquet and writes salida.parquet, offline. It waits for the person's approval in Trama, again after each change." },
                "main": { "type": "string", "pattern": PREP_NAME, "description": "The input whose rows are counted in and left out. Default: the only input." },
                "key": { "type": "array", "minItems": 1, "items": { "type": "string" }, "description": "Columns that identify a row of main in the result, with the same names in both; with it the step counts and lists the rows of main it left out, and the duplicated keys." },
                "checks": check_schema()
            },
            "required": ["name", "title", "technique", "says", "language", "code"],
            "additionalProperties": false
        }),
        _ => json!({
            "type": "object",
            "properties": {
                "name": name,
                "title": title,
                "description": { "type": "string", "maxLength": 2000, "description": "What a row is, for the boards that read the table." },
                "columns": { "type": "object", "additionalProperties": { "type": "string" }, "description": "Column descriptions by column name." },
                "checks": check_schema()
            },
            "required": ["name", "description"],
            "additionalProperties": false
        }),
    }
}

fn prep_node_schema(kind: &str, description: &str) -> Value {
    let num = |d: &str| json!({ "type": "number", "description": d });
    json!({
        "type": "object",
        "description": description,
        "properties": {
            "op": { "const": "add_node" },
            "ref": { "type": "string", "description": "Optional name for this new node." },
            "kind": { "const": kind },
            "x": num("Left edge in world units."),
            "y": num("Top edge in world units."),
            "spec": prep_spec_schema(kind),
            "expanded": { "type": "boolean", "description": "Open as a sheet (default 860 x 520). Default false." },
            "w": num("Open nodes only: width, 96 to 4000."),
            "h": num("Open nodes only: height, 64 to 4000.")
        },
        "required": ["op", "kind", "x", "y", "spec"],
        "additionalProperties": false
    })
}

fn params_schema() -> Value {
    json!({
        "type": "array",
        "maxItems": 100,
        "description": "Declared parameters in binding order ($1, $2… for PostgreSQL; ? for MySQL, MariaDB and SQLite; @name for BigQuery; query parameters for HTTP_GET), each with the value the board binds.",
        "items": {
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "[A-Za-z_][A-Za-z0-9_]*" },
                "type": { "enum": ["string", "number", "boolean"] },
                "required": { "type": "boolean", "description": "The query does not run without a value." },
                "value": { "description": "Value of the given type." }
            },
            "required": ["name", "type"],
            "additionalProperties": false
        }
    })
}

fn note_style() -> [(&'static str, Value); 4] {
    let pick = |values: &[&str], d: &str| json!({ "type": "string", "enum": values, "description": d });
    [
        ("background", pick(&["default", "gray", "blue", "green", "yellow", "rose", "purple"], "Card colour; Trama draws each for day and night. Default \"default\".")),
        ("font", pick(&["sans", "serif", "mono"], "Font family. Default \"sans\".")),
        ("size", pick(&["small", "normal", "large", "xlarge"], "Base text size: 12, 14, 17 or 21 px. Default \"normal\".")),
        ("align", pick(&["left", "center", "right"], "Text alignment. Default \"left\".")),
    ]
}

fn with_style(mut schema: Value) -> Value {
    let props = schema["properties"].as_object_mut().expect("properties");
    for (k, v) in note_style() {
        props.insert(k.into(), v);
    }
    schema
}

fn op_schema() -> Value {
    let num = |d: &str| json!({ "type": "number", "description": d });
    let statement = json!({ "type": "string", "description": "SQL connections: one read-only statement, at most 20000 characters. SAP_ODATA: <service>/<entity set>?<options>, read only by data preparation. SALESFORCE: one SOQL SELECT. ODOO: a JSON object {\"model\", \"fields\", \"domain\", \"order\", \"limit\", \"context\"}; a many2one field also gives <field>.name." });
    let path = json!({ "type": "string", "description": "HTTP_GET connections: path relative to the connection URL, for example \"rpc/trips_by_day\"; a whole segment {name} takes that parameter." });
    let rows = json!({ "type": ["string", "null"], "description": "HTTP_GET: dot path to the rows in the answer, such as \"data\"; null clears it." });
    let paging = json!({ "type": ["object", "null"], "description": "HTTP_GET on modulariot: read every page in one run. page and size are two query parameter names the query does not declare; Trama asks pages first, first+1, … until one has fewer than pageSize rows (at most 10 pages and 5,000 rows). null clears it.", "properties": { "page": { "type": "string" }, "size": { "type": "string" }, "pageSize": { "type": "integer", "minimum": 1, "maximum": 5000 }, "first": { "enum": [0, 1], "description": "First page number. Default 0." } }, "required": ["page", "size", "pageSize"], "additionalProperties": false });
    json!({
        "oneOf": [
            with_style(json!({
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
                    "text": { "type": "string", "description": "Markdown text of the note (CommonMark and GFM; each newline is a line break; colour as [text]{.red} or [text]{.bg-yellow}; max 20000 characters). See board_reference." }
                },
                "required": ["op", "x", "y", "text"],
                "additionalProperties": false
            })),
            {
                "type": "object",
                "description": "Add a query node: it holds one query of this board (add_query) and feeds the live nodes an edge connects it to. Folded it is 280 x 56; open it shows the editor (default 480 x 540).",
                "properties": {
                    "op": { "const": "add_node" },
                    "ref": { "type": "string", "description": "Optional name for this new node." },
                    "kind": { "const": "query" },
                    "x": num("Left edge in world units."),
                    "y": num("Top edge in world units."),
                    "queryId": { "type": "string", "description": "Query id, or the ref of an add_query earlier in this patch. One query node per query." },
                    "expanded": { "type": "boolean", "description": "Open with its editor. Default false." },
                    "w": num("Open nodes only: width, 96 to 4000."),
                    "h": num("Open nodes only: height, 64 to 4000.")
                },
                "required": ["op", "kind", "x", "y", "queryId"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Add a live node: a view of the rows of the query node an edge connects it to (add_edge from the query node). Omitted w/h use the kind's default size.",
                "properties": {
                    "op": { "const": "add_node" },
                    "ref": { "type": "string", "description": "Optional name for this new node." },
                    "kind": { "const": "live" },
                    "x": num("Left edge in world units."),
                    "y": num("Top edge in world units."),
                    "w": num("Width, 96 to 4000."),
                    "h": num("Height, 64 to 4000."),
                    "view": view_schema(),
                    "palette": { "type": ["string", "null"], "description": "Colour palette of this view: trama, mar, tierra, bosque, atardecer or viva. Omit to take the board's." }
                },
                "required": ["op", "kind", "x", "y", "view"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Add a filter node: it takes the rows of the query or filter node an edge connects to it and passes only the matching ones to the views and filters it feeds. Default 380 x 96. board_reference lists the conditions.",
                "properties": {
                    "op": { "const": "add_node" },
                    "ref": { "type": "string", "description": "Optional name for this new node." },
                    "kind": { "const": "filter" },
                    "x": num("Left edge in world units."),
                    "y": num("Top edge in world units."),
                    "w": num("Width, 96 to 4000."),
                    "h": num("Height, 64 to 4000."),
                    "filter": filter_schema()
                },
                "required": ["op", "kind", "x", "y"],
                "additionalProperties": false
            },
            prep_node_schema("source", "Add a source node: the rows of a file or of the query node an edge connects to it, or example rows until they exist. Folded 300 x 104."),
            prep_node_schema("step", "Add a step node: it transforms the rows of the sources and steps with an edge into it. Folded 320 x 132."),
            prep_node_schema("table", "Add a table node: it publishes the rows of the one source or step with an edge into it for every board of the project. Folded 300 x 150."),
            with_style(json!({
                "type": "object",
                "description": "Change an existing node: position and size; text and style (background, font, size, align) for notes; view for live nodes; filter for filter nodes; spec for source, step and table nodes; expanded for query, source, step and table nodes. Only the given fields change. A view with another kind keeps the fields both kinds share.",
                "properties": {
                    "op": { "const": "update_node" },
                    "id": { "type": "string", "description": "Node id or a ref added earlier in this patch." },
                    "x": num("New left edge."),
                    "y": num("New top edge."),
                    "w": num("New width, 96 to 4000."),
                    "h": num("New height, 64 to 4000."),
                    "text": { "type": "string", "description": "New Markdown text (notes only)." },
                    "view": view_schema(),
                    "palette": { "type": ["string", "null"], "description": "Live nodes: colour palette of this view (trama, mar, tierra, bosque, atardecer, viva); null takes the board's." },
                    "filter": filter_schema(),
                    "spec": { "type": "object", "description": "Source, step and table nodes: spec fields to change; each one given replaces the current one, null removes an optional one. The result must still be a valid spec of the node's kind." },
                    "expanded": { "type": "boolean", "description": "Query, source, step and table nodes: open or fold." }
                },
                "required": ["op", "id"],
                "additionalProperties": false
            })),
            {
                "type": "object",
                "description": "Remove a node and every edge attached to it. Removing a query node removes its query; its live nodes stay without a query.",
                "properties": {
                    "op": { "const": "remove_node" },
                    "id": { "type": "string", "description": "Node id." }
                },
                "required": ["op", "id"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Draw a directed arrow from one node to another. An edge from a query or filter node into a live or filter node makes it that node's only input. Prep edges go from a query node to a source, and from a source or step to a step or table; a table takes one input and feeds nothing, and prep edges form no cycle.",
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
                "description": "Add a query with its own text on a connection of this computer. Add a query node for it in the same patch. Trama runs it while its node or one of its views is on screen; live_node_read and board_snapshot run it once when it has not run yet.",
                "properties": {
                    "op": { "const": "add_query" },
                    "ref": { "type": "string", "description": "Optional name, usable as queryId by later operations in this patch." },
                    "connectionId": { "type": "string", "description": "From connection_list." },
                    "kind": { "enum": ["SQL", "HTTP_GET", "ODATA", "SOQL", "ODOO"], "description": "Default: the connection type's query kind; must match it." },
                    "statement": statement,
                    "path": path,
                    "rows": rows,
                    "paging": paging,
                    "parameters": params_schema(),
                    "everySeconds": { "type": "integer", "minimum": 10, "maximum": 86400, "description": "Refresh interval. Default 30. BigQuery connections run at most every 300 seconds." },
                    "timeoutSeconds": { "type": "integer", "minimum": 5, "maximum": 120, "description": "Time limit of one run. Default 20; raise it for heavy aggregations." },
                    "title": { "type": "string", "description": "Name shown on the query node, at most 200 characters." },
                    "paused": { "type": "boolean", "description": "Default false." }
                },
                "required": ["op", "connectionId"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Change a query: its connection (same query kind; the text stays), text, parameters (replaced as a whole), interval, time limit, title or pause. Every view of its query node changes.",
                "properties": {
                    "op": { "const": "update_query" },
                    "id": { "type": "string", "description": "Query id or ref." },
                    "connectionId": { "type": "string" },
                    "statement": statement,
                    "path": path,
                    "rows": rows,
                    "paging": paging,
                    "parameters": params_schema(),
                    "everySeconds": { "type": "integer", "minimum": 10, "maximum": 86400, "description": "BigQuery connections run at most every 300 seconds." },
                    "timeoutSeconds": { "type": "integer", "minimum": 5, "maximum": 120 },
                    "title": { "type": "string" },
                    "paused": { "type": "boolean" }
                },
                "required": ["op", "id"],
                "additionalProperties": false
            },
            {
                "type": "object",
                "description": "Remove a query no query node holds. Removing a query node removes its query.",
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
            },
            {
                "type": "object",
                "description": "Set the colour palette of the board's views. A view with its own palette keeps it.",
                "properties": {
                    "op": { "const": "set_palette" },
                    "palette": { "type": ["string", "null"], "description": "trama, mar, tierra, bosque, atardecer or viva; null takes the project's." }
                },
                "required": ["op", "palette"],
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
            "discovery_guide",
            "Call this when the person asks a question about their data or their operation, or starts a new subject, before you propose or build anything. Without method: the rules of the discovery conversation, the plan board and the list of methods. With method: that method's opening questions, data roles or sources, analyses or steps, boards, SQL patterns and pitfalls; data-preparation goes together with the method of the question when the plan needs files or several systems. Same text as the trama://discovery resources.",
            json!({
                "type": "object",
                "properties": {
                    "method": {
                        "type": "string",
                        "enum": METHODS.iter().map(|(name, _)| *name).collect::<Vec<_>>(),
                        "description": "Method name from the list the call without method returns."
                    }
                },
                "additionalProperties": false
            }),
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
            "Read what a query, filter or live node shows now: its query (connection, kind, text, parameters), a one-line summary, its state (cargando, vivo, atrasado, sin_conexion, error, falta_credencial, falta_conexion, sin_definir, al_preparar), the time of the reading, the error if any, and the last rows of the reading (default 50, max 500) with truncated true when rows were left out. Uses the cached reading when the board is not open. On the open board, a query that has not run yet runs once and the call waits up to 15 s for its rows.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "nodeId": { "type": "string", "description": "Id of a query, filter or live node from board_get." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Rows to return, the latest ones. Default 50." }
                },
                "required": ["boardId", "nodeId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "board_snapshot",
            "Render a board (or a region of it) to a PNG image so you can check your layout and what each view draws. Views are drawn as the board shows them at the zoom of the image. A whole board draws views in a compact form: a title and a summary, at most two columns of a table, or grey bars. To read a table or a chart, pass the region of one or a few views. Maps come without their base map. Returns the image, the world rectangle it shows and `problems`, what could not be drawn.",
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
            "board_focus",
            "Optional. Show the person where you are looking or what you are about to change: Trama moves your cursor to the given nodes or region with your short note. Changes nothing on the board.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "nodeIds": { "type": "array", "minItems": 1, "maxItems": 50, "items": { "type": "string" }, "description": "Nodes of this board you are looking at." },
                    "region": {
                        "type": "object",
                        "description": "World rectangle you are looking at, when it is not a set of nodes.",
                        "properties": {
                            "x": { "type": "number" }, "y": { "type": "number" },
                            "w": { "type": "number" }, "h": { "type": "number" }
                        },
                        "required": ["x", "y", "w", "h"],
                        "additionalProperties": false
                    },
                    "note": { "type": "string", "description": "What you are doing, in the person's language, at most 140 characters (for example \"Reviso la serie de viajes\")." }
                },
                "required": ["boardId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "board_export",
            "Write an image of a board, one node or some nodes to a file in the project's exportaciones/ folder, as readers see it: query and filter nodes and their edges are left out, views show the rows this computer last read, colours follow the app's theme. Never replaces a file: a taken name gets \" (2)\". Returns path (absolute), format, width and height (pixels for png; CSS pixels for svg), scale or dpi, bytes, reduced (true when a large png came out smaller than asked) and problems.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": "Board id. Default: the board open in the window." },
                    "format": { "enum": ["png", "svg"], "description": "svg keeps text as text and scales without loss; png is a picture." },
                    "scale": { "enum": [1, 2, 4], "description": "png only: pixels per CSS pixel (1 = 96 dpi). Default 2. Not with dpi." },
                    "dpi": { "enum": [150, 300], "description": "png only: print resolution instead of scale." },
                    "nodeIds": { "type": "array", "minItems": 1, "maxItems": 200, "items": { "type": "string" }, "description": "Only these notes and views, framed together. Default: the whole board." }
                },
                "required": ["format"],
                "additionalProperties": false
            }),
            false,
        ),
        tool(
            "story_get",
            "Return the default story of a board as JSON: the document Trama writes from its notes, views and the folder's plan board. Start from it, rewrite it, then pass it to story_export.",
            json!({
                "type": "object",
                "properties": { "boardId": { "type": "string", "description": "Board id. Default: the board open in the window." } },
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "story_export",
            "Render a story of a board as one self-contained HTML file (fonts and figures inline, no network request when opened) in the project's exportaciones/ folder. Figures are drawn from the board's views in the day palette. format slides: 16:9 slides; page: an article for phone and desktop; report: the print-ready A4 report as HTML (Trama does not print it from here). Returns path (absolute), format, bytes and problems (what could not be drawn).",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": "Board id. Default: the board open in the window." },
                    "format": { "enum": ["slides", "page", "report"] },
                    "story": {
                        "type": "object",
                        "description": "Same shape as story_get returns. Text fields take note Markdown. board_reference, section Exports and stories, says how to write it.",
                        "properties": {
                            "title": { "type": "string", "minLength": 1 },
                            "subtitle": { "type": "string" },
                            "date": { "type": "string", "description": "YYYY-MM-DD." },
                            "author": { "type": "string" },
                            "question": { "type": "string", "description": "The question the analysis answers, one sentence." },
                            "sections": {
                                "type": "array",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "kind": { "enum": ["question", "finding", "figure", "text", "decisions", "limits", "next", "closing"] },
                                        "heading": { "type": "string" },
                                        "body": { "type": "string" },
                                        "figures": {
                                            "type": "array",
                                            "items": {
                                                "type": "object",
                                                "properties": {
                                                    "nodes": { "type": "array", "minItems": 1, "items": { "type": "string" }, "description": "Ids of notes or views of this board drawn as one picture, usually one view." },
                                                    "caption": { "type": "string" }
                                                },
                                                "required": ["nodes"],
                                                "additionalProperties": false
                                            }
                                        },
                                        "evidence": { "type": "string", "description": "finding only: what supports it." },
                                        "limits": { "type": "string", "description": "finding only: what it does not allow to conclude." }
                                    },
                                    "required": ["kind", "heading"],
                                    "additionalProperties": false
                                }
                            }
                        },
                        "required": ["title", "sections"],
                        "additionalProperties": false
                    }
                },
                "required": ["format", "story"],
                "additionalProperties": false
            }),
            false,
        ),
        tool(
            "board_share_status",
            "Read whether a board of the open project is shared: shared (false when it is not, or when sharing is not set up or the person has no session), and when shared its shareId, url, access (solo_yo, organizacion or enlace), invites (count), version and updatedAt. Read-only: publishing, changing access and unsharing are done by the person in Trama.",
            json!({
                "type": "object",
                "properties": { "boardId": { "type": "string", "description": BOARD_ID } },
                "required": ["boardId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "connection_types",
            "List the connection types Trama knows: id, label, available (false for types coming later), fields with type, required and default, accepted credential kinds, how it is tested, its operation kind (HTTP_GET, SQL, ODATA, SOQL or ODOO) and preparationOnly (rows read only by data preparation). Also lists credential kinds and their fields, secret fields marked.",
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
            "List the person's data connections: id, name, type, target (URL without query string, host:port/database or file path), settings (pool settings included), pool (connections inUse, idle, max and waiting, once it ran), status (active, untested, failing, missing_credential), origin, the credential it uses (ref, name, kind), use count, last use, last test and the last error with its stage. Never includes secrets.",
            json!({ "type": "object", "properties": {}, "additionalProperties": false }),
            true,
        ),
        tool(
            "connection_create",
            "Create a data connection without a secret. Link an existing credential with credentialRef (from credential_list); otherwise a connection that needs one stays missing_credential until the person picks or creates it; call connection_open to show them the form. Never ask the person for a secret in chat; no tool accepts one. SQLite connections are added by the person only.",
            json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Display name, for example \"Flota\"." },
                    "type": { "enum": ["POSTGREST", "POSTGRESQL", "MYSQL", "MARIADB", "BIGQUERY"], "description": "See connection_types." },
                    "target": { "type": "string", "description": "POSTGREST: https base URL without user:password@ or query string. BIGQUERY: project.dataset, or dataset when a service account names the project. Not used by database types." },
                    "settings": {
                        "type": "object",
                        "description": "Database types: host, port (default 5432 or 3306), database (required for POSTGRESQL), tls and caCert. tls is the engine's mode: POSTGRESQL disable, allow, prefer, require, verify-ca or verify-full (default); MYSQL and MARIADB disabled, preferred, required, verify-ca or verify-identity (default). disable, allow, prefer, disabled and preferred can send the password unencrypted to a remote host. caCert is an absolute path to a PEM file of CA certificates for the verify modes. Pool: poolMaxConnections (1 to 16, default 2) connections at most, which is also how many board queries run at once on it; poolAcquireSeconds (1 to 120, default 10) wait for a free connection; poolIdleSeconds (10 to 3600, default 60) close an unused connection; poolLifetimeSeconds (60 to 86400, default 1800) replace a connection. Keep the defaults unless the person asks; raise poolMaxConnections only for a server that allows it. BIGQUERY: maxBytesBilledGb (1 to 100, default 1), the most one run may bill.",
                        "properties": {
                            "host": { "type": "string" },
                            "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                            "database": { "type": "string" },
                            "tls": { "enum": ["disable", "allow", "prefer", "require", "verify-ca", "verify-full", "disabled", "preferred", "required", "verify-identity"] },
                            "caCert": { "type": "string" },
                            "poolMaxConnections": { "type": "integer", "minimum": 1, "maximum": 16 },
                            "poolAcquireSeconds": { "type": "integer", "minimum": 1, "maximum": 120 },
                            "poolIdleSeconds": { "type": "integer", "minimum": 10, "maximum": 3600 },
                            "poolLifetimeSeconds": { "type": "integer", "minimum": 60, "maximum": 86400 },
                            "maxBytesBilledGb": { "type": "integer", "minimum": 1, "maximum": 100 }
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
            "connection_open",
            "Open Trama's Connections window on one connection so the person lands on what they must do there. focus \"credential\" (default when the connection has no credential) opens its credential form with the first field focused and the type's credential kind chosen; \"details\" shows the connection. Returns what it opened and whether the connection has a credential. Never ask the person to paste a secret in chat; they type it in that form.",
            json!({
                "type": "object",
                "properties": {
                    "connectionId": { "type": "string", "description": "Connection id from connection_list or connection_create." },
                    "focus": { "enum": ["credential", "details"], "description": "What to open. Default: credential when the connection has none, else details." }
                },
                "required": ["connectionId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "operation_list",
            "List the stored operations of a connection: id, name, kind (HTTP_GET or SQL), path or statement, declared parameters (name, type, required, const), isolation and isActive. Board queries keep their own text; copy an operation's statement or path into add_query to use it on a board.",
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
            "Create or replace a read-only operation under a connection. POSTGREST connections take HTTP_GET with a path; POSTGRESQL, MYSQL, MARIADB, SQLITE and BIGQUERY take SQL with one statement whose parameters bind in declaration order ($1, $2 for PostgreSQL; ? for MySQL, MariaDB and SQLite) or by name (@name for BigQuery). Without id it is created with a new id. The request uses the connection's stored credential; no argument takes a secret.",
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
        tool(
            "query_run",
            "Run a query with its own text on a connection, without storing it, and return {columns, rows, rowCount, truncated}. Same read-only rules and limits as operation_run. Use it to see the columns before you add the query to a board. On the connection proyecto (the tables of prep_tables) the answer has quality example or sample when a table it reads is not complete.",
            json!({
                "type": "object",
                "properties": {
                    "connectionId": { "type": "string" },
                    "kind": { "enum": ["SQL", "HTTP_GET"], "description": "Default: the connection type's query kind." },
                    "statement": { "type": "string", "description": "SQL: one read-only statement." },
                    "path": { "type": "string", "description": "HTTP_GET: path relative to the connection URL; a {name} segment takes that parameter." },
                    "rows": { "type": "string", "description": "HTTP_GET: dot path to the rows in the answer, such as data. Optional." },
                    "paging": { "type": "object", "description": "HTTP_GET on modulariot: {page, size, pageSize, first?} to read every page, as in add_query.", "properties": { "page": { "type": "string" }, "size": { "type": "string" }, "pageSize": { "type": "integer", "minimum": 1, "maximum": 5000 }, "first": { "enum": [0, 1] } }, "required": ["page", "size", "pageSize"], "additionalProperties": false },
                    "parameters": params_schema(),
                    "limit": { "type": "integer", "minimum": 1, "maximum": 500 },
                    "timeoutSeconds": { "type": "integer", "minimum": 5, "maximum": 120, "description": "Time limit. Default 20." },
                    "boardId": { "type": "string", "description": "The board the result is for, recorded in the connection's activity." }
                },
                "required": ["connectionId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "connection_schema",
            "List the schemas, tables, views and columns (with types) of a SQL connection, read-only. Call it before writing SQL for a connection. Filter with schema and table (case-insensitive substrings). BigQuery lists the connection's dataset and the project's other datasets as schemas. Answers hold at most 300 tables and 3,000 columns; truncated says when some were left out. Cached for 10 minutes; refresh reads it again.",
            json!({
                "type": "object",
                "properties": {
                    "connectionId": { "type": "string" },
                    "schema": { "type": "string", "description": "Only schemas whose name contains this text." },
                    "table": { "type": "string", "description": "Only tables and views whose name contains this text." },
                    "refresh": { "type": "boolean", "description": "Read the catalog again instead of the cached copy." }
                },
                "required": ["connectionId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "prep_file_profile",
            "Profile a data file inside the project folder before loading it: format, sheets (Excel), header row, encoding and delimiter (CSV, TSV, TXT), row count, per column its name, type (text, number, integer, date, datetime, boolean), share of rows with a value and its first 5 distinct non-empty values in file order, and 5 preview rows. A workbook is profiled one sheet at a time: the first, or options.sheet; a file with several sheets needs one source per sheet. Nothing is loaded. Call it before prep_load_file, and pass the options you would give the source to see their effect. A date or number typed text has a format the reader did not recognise.",
            json!({
                "type": "object",
                "properties": {
                    "path": prep_path(),
                    "options": file_options()
                },
                "required": ["path"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "prep_load_file",
            "Load a data file inside the project folder into a source node of a board (CSV, TSV, TXT with a detected delimiter, JSON, NDJSON, Parquet, Excel). The file is copied into the project data with a typed copy; the source's origin options (sheet, headerRow, delimiter, encoding) apply. Its descendants become stale: call prep_run next. Returns the prep_status answer for the board. Fails with busy while the board runs.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "nodeId": { "type": "string", "description": "Id of a source node whose origin type is file." },
                    "path": prep_path()
                },
                "required": ["boardId", "nodeId", "path"],
                "additionalProperties": false
            }),
            false,
        ),
        tool(
            "prep_run",
            "Start a run of a board's preparation: every stale source, step and table, or the given nodes and the stale nodes they need. Returns at once with the run id; follow it with prep_status. A board runs one run at a time (busy otherwise). A board that breaks a rule is refused with that rule's code (prep_status lists them all); engine_missing means the person must download the engine from a source card. A Python step waits for the person to approve it in Trama; you cannot approve it.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "nodes": { "type": "array", "items": { "type": "string" }, "maxItems": 500, "description": "Node ids to run even when not stale." },
                    "reload": { "type": "array", "items": { "type": "string" }, "maxItems": 500, "description": "Source ids to load again: a file source from its current file with its current options, a query source from its query." },
                    "sample": { "type": "boolean", "description": "true runs a sample pass first, false skips it. Default: a sample pass when the sources hold more than 200,000 rows." }
                },
                "required": ["boardId"],
                "additionalProperties": false
            }),
            false,
        ),
        tool(
            "prep_status",
            "State of a board's preparation: per source, step and table its id, name, title, kind, status (waiting_file, stale, queued, running, done, error, needs_review), quality (example, sample, complete), rows in and out, rows left out and duplicates (numbers on a step with a key, 0 when none), failed checks and error; the run in progress or the board's last run since Trama started, with its status (running, done, error, cancelled), pass (sample, complete) and, once finished, seconds; null before the first run; engine ready or missing; and problems, the rules the board breaks. After prep_run, call it every few seconds until run.id is the returned runId and run.status is not running.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID }
                },
                "required": ["boardId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "prep_rows",
            "Rows of a source, step or table after its last run: its result, its main input (in), the rows of the main input left out by the step's key (out), or the rows failing check i (check:<i>, 0-based in the node's checks). At most 200 rows from offset; total is the count of all rows of the tab.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "nodeId": { "type": "string" },
                    "tab": { "type": "string", "pattern": "^(result|in|out|check:[0-9]+)$", "description": "Default result." },
                    "offset": { "type": "integer", "minimum": 0, "description": "Default 0." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Default 50." }
                },
                "required": ["boardId", "nodeId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "prep_profile",
            "Column profile of a node's result: per column its type, rows, share with a value, exact count of distinct non-empty values, minimum, maximum, the ten most frequent values and, for numbers and dates, seven histogram bins. Use it to find empty columns, wrong types and outliers before writing a step.",
            json!({
                "type": "object",
                "properties": {
                    "boardId": { "type": "string", "description": BOARD_ID },
                    "nodeId": { "type": "string" }
                },
                "required": ["boardId", "nodeId"],
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "prep_tables",
            "Tables the project published, with their manifests: name, title, description, the board and node that publish it, columns (type, description, completeness, distinct count), rows, quality and check results. Boards read them through the connection proyecto with DuckDB SQL such as select * from <name>. A table whose quality is example or sample gives no finding.",
            json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "recipe_list",
            "Recipes of the catalog and the recipes installed in the open project. Per recipe: id, version, title, summary, the questions it answers, the systems it reads (role, connection type, what each must give), its parameters with defaults, the tables it publishes, its boards and controls, and its readme. installed lists the entries of recetas.json: recipeId, version, the connection of each role, parameters and board ids.",
            json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            true,
        ),
        tool(
            "recipe_install",
            "Install a recipe in the open project. Trama creates the board \"Preparación · <title>\" with a query on the bound connection for each source, the steps and the tables; then the recipe's analysis boards and the board \"Controles · <title>\"; records them in recetas.json and starts the preparation. A FILE role takes no connection: its source waits for the person's file. Returns installed {recipeId, version, prepBoardId, boardIds, controlsBoardId} and runId; follow the run with prep_status.",
            json!({
                "type": "object",
                "properties": {
                    "recipeId": { "type": "string", "description": "A recipe id from recipe_list." },
                    "connections": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "description": "The connection id (from connection_list) of each system role that is not FILE: {\"<role>\": \"<connectionId>\"}. The connection's type must be the role's type."
                    },
                    "parameters": {
                        "type": "object",
                        "description": "Values of the parameters to change: {\"<name>\": value}. A parameter left out takes its default."
                    }
                },
                "required": ["recipeId", "connections"],
                "additionalProperties": false
            }),
            false,
        ),
    ]
}

fn prep_path() -> Value {
    json!({ "type": "string", "description": "Path of the file relative to the project folder, for example trabajo/viajes.csv or adjuntos/2026-12-13/ventas.xlsx." })
}

fn file_options() -> Value {
    json!({
        "type": "object",
        "description": "Read options. Omit them to let Trama detect the encoding and delimiter and use the first row (CSV) or the first used row (Excel) as the header.",
        "properties": {
            "sheet": { "type": "string", "description": "Excel: sheet name. Default the first sheet." },
            "headerRow": { "type": "integer", "minimum": 1, "description": "Row number of the column names, counting from 1 as a spreadsheet shows it." },
            "delimiter": { "type": "string", "minLength": 1, "maxLength": 4, "description": "CSV: the column separator, such as ; or |." },
            "encoding": { "enum": ["utf-8", "utf-16", "latin-1"] }
        },
        "additionalProperties": false
    })
}

/// Tools answered by the bridge itself, without the app.
pub fn is_local(name: &str) -> bool {
    name == "board_reference"
}

pub fn known(name: &str) -> bool {
    all().iter().any(|t| t.name == name)
}
