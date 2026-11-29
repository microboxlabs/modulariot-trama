# Trama board reference

Trama is a desktop app with an infinite board (canvas). The person watches the board while you edit it: every change you make appears live in their Trama window, and each `board_patch` call is one step they can undo.

## Workflow

1. `board_list` to see the project open in Trama and its boards, or `board_create` to start a new one (it opens in the window).
2. `board_open` to show an existing board in the window before you edit it.
3. `board_get` to read the board and its `revision`.
4. `board_patch` in small, coherent steps (for example: one column of notes and its edges). Pass the latest `revision` as `ifMatch`. Each call returns the new `revision` and the ids it created.
5. `board_snapshot` to look at the result and fix overlaps or unreadable notes.
6. If `board_patch` fails with `revision_conflict`, the person changed the board: call `board_get` again, re-plan with the current content, and retry. Do not undo their changes.

Use `board_delete` only when the person asks to delete a whole board. Pass its ID and the `revision` from `board_get` as `ifMatch`. Deletion is permanent and updates the sidebar. Use `board_patch` to remove individual notes.

## Document

A board is a JSON document:

```json
{
  "id": "b_1a2b3c4d5e6f",
  "title": "Plan de ventas",
  "nodes": { "n_…": { "id": "n_…", "kind": "note", "x": 0, "y": 0, "w": 220, "h": 140, "z": 1, "spec": { "text": "…" } } },
  "edges": { "e_…": { "id": "e_…", "from": "n_…", "to": "n_…" } },
  "frames": {},
  "queries": { "q_…": { "connectionId": "…", "operationId": "…", "parameters": {}, "refresh": { "everySeconds": 30 } } }
}
```

- `nodes` and `edges` are maps keyed by id. Ids are assigned by Trama; inside one patch, use `ref` names to point at nodes you are adding.
- `z` is the paint order (higher is on top). Trama assigns it; new nodes go on top.
- `frames` is reserved; leave it empty.
- `queries` are read by live nodes; see Live nodes.

## Node kinds

| kind | Fields | Notes |
|---|---|---|
| `note` | `spec: { "text": string }` | A card with plain text. Newlines are kept. No Markdown rendering. |
| `live` | `queryId`, `view: { kind, spec }` | Shows a query of the board, refreshed while it is on screen. See Live nodes. |

## Edges

An edge is a directed arrow `from` → `to` between two nodes. Trama routes it automatically between the closest facing sides; you only choose the two nodes. A node cannot connect to itself, and two nodes can have at most one edge between them (in either direction). Removing a node removes its edges.

## Coordinates and sizing

- World units equal screen pixels at 100 % zoom. `x` grows to the right, `y` grows downward. `x`, `y` are the top-left corner of a node.
- The origin has no meaning; place new content near existing content, or around (0, 0) on an empty board.
- Note size: default 220 × 140, minimum 96 × 64, maximum 4000 × 4000.
- Note text is 14 px with a 20 px line height and 14 px padding. A 220-wide note fits about 26 characters per line. Text that does not fit is cut with an ellipsis, so size each note to its text: `h ≈ 26 + 20 × lines`, `w` 220 to 320 for short notes, up to 480 for paragraphs.

## Layout guidance

- Leave 40 px between notes. A grid of 220-wide notes uses columns 260 apart.
- Lay out flows left to right (columns are stages, rows are items), or top to bottom for hierarchies. Point edges in the direction of the flow.
- Keep related notes close; separate groups by 120 px or more. Use a short title note above a group instead of frames.
- Avoid overlaps and crossing edges. Check with `board_snapshot`.
- Prefer many short notes (one idea each) over one long note.

## Live nodes

A query (`queries` in the board) names a stored operation with its parameter values and a refresh interval (`everySeconds`, 10 to 86400, default 30). It holds no URL, SQL or secret. Trama runs it while a node showing it is on screen and the window is open; several nodes can share one query and it still runs once.

A live node shows one query through a view kind. Column roles name columns of the operation's rows; numbers that arrive as text ("12.50") and ISO dates are read as such.

| view.kind | spec | Default size | Shows |
|---|---|---|---|
| `timeseries` | `time` (column, required), `value` (numeric column, required), `series` (column that splits lines, or null), `label`, `unit` | 420 × 240 | Lines over time; far away a sparkline and the last value. |
| `indicator` | `value` (numeric column, required), `time` (column to order rows, or null), `label`, `unit`, `sparkline` (default true), `decimals` (0 to 6 or null) | 260 × 180 | The latest value, its change from the previous reading, a sparkline when `time` is set. |

Unknown spec fields are refused. Changing `view.kind` with `update_node` keeps the fields both kinds have; give the new kind's required columns in `view.spec` when the old view lacks them.

Steps:

1. `connection_list`, `operation_list`, then `operation_run` once to see the columns.
2. `board_patch` with `add_query` (give it a `ref`) and `add_node` with `kind: "live"`, `queryId` set to that ref and a `view`.
3. `live_node_read` to check what the node shows: a one-line `summary`, `status`, `readingAt`, the `error` when it fails, and the latest rows (`limit`, default 50, max 500; `truncated` is true when rows were left out).

States: `cargando` (first run), `vivo`, `atrasado` (the last reading is old or came from the cache), `sin_conexion` (the host did not answer), `error` (the run failed; `error.stage` and `error.message` say why), `falta_credencial` (the connection has no usable credential; the person fixes it in Trama › Conexiones).

`update_query` changes parameters or the interval for every node that shows the query. Removing a live node removes its query when no other node shows it; `remove_query` removes a query no node shows.

## Connections

Trama keeps the person's data connections and credentials on this computer (`origin: local`). `connection_types` lists the types, their fields and the credential kinds each accepts.

| Type | Where | Operations |
|---|---|---|
| `POSTGREST` | `target`: https base URL of a PostgREST API | `HTTP_GET` |
| `POSTGRESQL`, `MYSQL`, `MARIADB` | `settings`: `host`, `port`, `database`, `tls` (the engine's sslmode, default full verification), `caCert` | `SQL` |
| `SQLITE` | a file the person picks | `SQL` |
| `BIGQUERY` | `target`: `project.dataset` | none yet |

- A credential is its own object (`credential_list`): one may serve several connections. You never see or send its secret.
- `connection_list` shows `status`: `active`, `untested`, `failing` (see `lastError.stage`: `dns`, `tcp`, `tls`, `auth`, `http`, `query`, `config`, `credential`) or `missing_credential`.
- `connection_create` creates one without a secret. Pass `credentialRef` to reuse an existing credential of an accepted kind. Otherwise, if it needs one, tell the person to open Trama › Conexiones and pick or create it there.
- `connection_test` checks the connection with its stored credential.

## Operations

An operation is a stored read-only request under a connection. A saved query names it with `{connectionId, operationId, parameters}`.

- `operation_list` lists the operations of a connection.
- `operation_save` creates or replaces one: `name` and `parameters`, each with `name`, `type` (`string`, `number`, `boolean`), optional `required` and optional `const` (a fixed value no run can change). `HTTP_GET` takes `path` relative to the connection URL (for example `rpc/trips_by_day`). `SQL` takes one `statement`; parameters bind in declaration order as `$1, $2…` (PostgreSQL) or `?` (MySQL, MariaDB, SQLite). Cast in PostgreSQL when needed (`$1::date`).
- `operation_run` runs one with parameter values. It returns `columns`, up to `limit` `rows` (default 50), `rowCount` and `truncated`. Pass `boardId` so the person sees which board used it.

SQL runs inside a read-only transaction (SQLite: a read-only file); the database refuses writes, DDL and a second statement. Numbers and booleans come as JSON numbers and booleans, decimals and dates as text, bytes are refused (cast them). Runs stop at 20 seconds, 5,000 rows, 2 MiB or 100 columns. Every value must be text, a number, true/false, null or a flat list. BigQuery connections cannot run operations yet.

No tool accepts or returns a secret, and unknown arguments are refused. Never ask the person to paste a token, password or key in the chat.

## Errors

Tool errors are JSON objects `{ "error": { "code", "message", … } }`. Codes:

| code | Meaning | What to do |
|---|---|---|
| `trama_not_running` | The Trama app is not open. | Ask the person to open Trama, then retry. |
| `wrong_project` | You run inside another Trama project than the one open in the window. `openProject` names it. | Ask the person to open your project in Trama; do not edit the other one. |
| `not_ready` | The window is still loading. | Wait a second and retry. |
| `board_not_found` | No board has that id. | Call `board_list`. |
| `revision_conflict` | The board changed since your `revision`. `currentRevision` is included. | `board_get`, re-plan, retry. |
| `invalid_patch` | One or more operations are invalid; nothing was applied. `problems` lists each by operation index (for example `unknown_operation`, `missing_parameter`, `invalid_spec`, `query_in_use`). | Fix those operations and resend the whole patch. |
| `node_not_found` | `live_node_read` got an id that is not a live node of that board. | Call `board_get`. |
| `invalid_arguments` | The arguments do not match the tool schema. | Fix the arguments. |
| `timeout` | The window did not answer in time. | Retry once. |
| `connection_not_found` | No connection has that id. | Call `connection_list`. |
| `invalid_connection` | The server refused the connection; `message` says why (for example a target that is not https). | Fix the arguments. |
| `connections_unavailable` | The local connection store could not be opened. | Retry once; if it persists, tell the person. |
| `not_found` | No connection or operation has that id. | Call `connection_list` or `operation_list`. |
| `inactive` | The connection or operation is switched off. | Tell the person. |
| `not_supported` | The connection type cannot run this operation kind here (BigQuery, or `SQL` on PostgREST). | Use the type's operation kind. |
| `credential_unusable` | The stored credential is missing or cannot be sent by this connection (an API-key header other than `authorization`, `x-api-key` or `apikey`). | Ask the person to fix it in Trama › Conexiones. |
| `upstream_failed` | The target or database refused, redirected or did not answer rows. `status` holds the HTTP status, `stage` where it failed, `engineCode` and `detail` the database's own code and text. | Fix the path, statement or parameters; stage `auth` means the credential was refused. |
| `limit_exceeded` | The answer passed a time, row, size or column limit. | Narrow the operation with parameters or a `select` const. |
| `busy` | 8 operations are already running. | Retry in a moment. |
