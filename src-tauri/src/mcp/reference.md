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
  "frames": {}
}
```

- `nodes` and `edges` are maps keyed by id. Ids are assigned by Trama; inside one patch, use `ref` names to point at nodes you are adding.
- `z` is the paint order (higher is on top). Trama assigns it; new nodes go on top.
- `frames` is reserved; leave it empty.

## Node kinds

Only one kind exists today:

| kind | spec | Notes |
|---|---|---|
| `note` | `{ "text": string }` | A white card with plain text. Newlines are kept. No Markdown rendering. |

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

## Connections

Trama keeps the person's data connections on this computer. A connection is a datasource: `name`, `type` (`POSTGREST` or `BIGQUERY`) and `target` (the https base URL of a PostgREST API, or `project.dataset`).

- `connection_list` lists them with `status`: `ok`, `missing_credential` (the person has not entered the secret yet) or `test_failed` (the last test did not pass).
- `connection_create` creates one without a secret. If it needs a credential, tell the person to open Trama › Configuración › Conexiones and enter it there.
- `connection_test` checks that the target answers with the stored credential.

## Operations

An operation is a stored read-only `HTTP_GET` request under a `POSTGREST` connection. A saved query names it with `{connectionId, operationId, parameters}`.

- `operation_list` lists the operations of a connection.
- `operation_save` creates or replaces one: `name`, `path` relative to the connection URL (for example `rpc/trips_by_day`), and `parameters`, each with `name`, `type` (`string`, `number`, `boolean`), optional `required` and optional `const` (a fixed value no run can change).
- `operation_run` runs one with parameter values. It returns `columns`, up to `limit` `rows` (default 50), `rowCount` and `truncated`.

Runs stop at 20 seconds, 5,000 rows, 2 MiB or 100 columns. Every value must be text, a number, true/false, null or a flat list. BigQuery connections cannot run operations yet.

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
| `invalid_patch` | One or more operations are invalid; nothing was applied. `problems` lists each by operation index. | Fix those operations and resend the whole patch. |
| `invalid_arguments` | The arguments do not match the tool schema. | Fix the arguments. |
| `timeout` | The window did not answer in time. | Retry once. |
| `connection_not_found` | No connection has that id. | Call `connection_list`. |
| `invalid_connection` | The server refused the connection; `message` says why (for example a target that is not https). | Fix the arguments. |
| `connections_unavailable` | The local connection store could not be opened. | Retry once; if it persists, tell the person. |
| `not_found` | No connection or operation has that id. | Call `connection_list` or `operation_list`. |
| `inactive` | The connection or operation is switched off. | Tell the person. |
| `not_supported` | The connection type cannot run operations here (BigQuery). | Use a PostgREST connection. |
| `credential_unusable` | The stored credential is missing or cannot be sent by an operation (only `authorization`, `x-api-key` and `apikey` headers). | Ask the person to fix it in Trama › Configuración › Conexiones. |
| `upstream_failed` | The target refused, redirected or did not answer rows. `status` holds its HTTP status. | Check the path and parameters; a 401 or 403 means the credential was refused. |
| `limit_exceeded` | The answer passed a time, row, size or column limit. | Narrow the operation with parameters or a `select` const. |
| `busy` | 8 operations are already running. | Retry in a moment. |
