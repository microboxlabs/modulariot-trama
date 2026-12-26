# trama-island

Runs Trama recipes without the desktop app. `agent` takes its plan from the platform over OpAMP, runs the recipes on their schedules, sends findings and run reports, and runs the queries of shared boards. `run` and `verify` run the recipes of a local config file, for recipe development.

## Commands

| Command | What it does |
| --- | --- |
| `trama-island agent --data <folder> [--previous-data <folder>] [--config island.toml]` | Runs until Ctrl-C, SIGTERM or the platform's restart command. With `--previous-data`, uses that folder instead when it holds an enrolled island. See [Agent](#agent). |
| `trama-island run --config island.toml` | Runs each recipe of the file once. See [run and verify](#run-and-verify). |
| `trama-island verify --config island.toml` | `run`, then checks each recipe's `pruebas/esperado.json` and prints a table. |

## Agent

**Docker.** Trama shows this command, with the token, when you add an island in Ajustes › Islas:

```sh
docker run -d --name trama-island --restart unless-stopped -v trama-island:/data \
  -e TRAMA_PLATFORM_URL=https://platform.example.com -e TRAMA_ISLAND_ENROLLMENT=<token> \
  ghcr.io/microboxlabs/trama-island:<version>
```

For an install file, add `-v /srv/island/island.toml:/config/island.toml:ro` before the image and `--config /config/island.toml` after it. `docker stop` kills the process after 10 s: use `docker stop -t 60 trama-island` so runs in progress can end.

An island installed before 0.2.4 runs as `trama-isla` with its volume at `/datos`. Update it with its own command and the new image: the image uses `/datos` when it holds the island's identity, so it does not enroll again.

**From source:**

```sh
TRAMA_PLATFORM_URL=http://localhost:8080 TRAMA_ISLAND_ENROLLMENT=<token> \
  cargo run --manifest-path src-tauri/Cargo.toml -p trama-island -- agent --data /tmp/island
```

| Variable | Use |
| --- | --- |
| `TRAMA_PLATFORM_URL` | Platform base URL: https, or http to localhost or 127.0.0.1. Read on the first start; the identity file keeps it. |
| `TRAMA_ISLAND_ENROLLMENT` | The enrollment token. Read only while the island has no identity. |
| `HTTPS_PROXY`, `NO_PROXY` | Proxy for the platform, the board server and the connections over HTTP: every type except PostgreSQL, MySQL, MariaDB and SQLite. Put in `NO_PROXY` the hosts to reach without the proxy. |

| Exit code | When |
| --- | --- |
| 0 | Ctrl-C, SIGTERM or the restart command. |
| 1 | A file under `--data` cannot be read or written, or the identity has no keys. |
| 2 | Wrong command line or install file, a missing variable on the first start, or the platform refused the token. |

### Install file

```toml
duckdb = "/opt/duckdb/duckdb"
recipes_dir = "recetas"
send_error_text = true

[connections.archivo]
type = "SQLITE"
settings = { path = "/data/archivo.sqlite" }

[connections.erp]
type = "ODOO"
target = "https://erp.example.com"
settings = { database = "produccion", api = "json2" }
credential = { kind = "USERNAME_PASSWORD", username = "trama@example.com", password_env = "ERP_API_KEY" }
```

| Key | Notes |
| --- | --- |
| `duckdb` | DuckDB CLI 2.0.1. Default: `duckdb` in PATH. Without it the agent starts and its runs fail with `internal`. |
| `recipes_dir` | One folder per recipe id, for recipes outside the built-in catalog. The catalog is searched first. |
| `send_error_text` | `true` puts the error message in the run reports. Default `false`: reports carry the code and the stage. |
| `connections.<name>` | As in [the config of `run`](#config). They never leave this computer. A sealed connection of the plan with the same name takes its place. Without its secret variable a connection is not usable. |

Relative paths start at the install file's folder.

### What the agent does

1. On the first start it creates its keys, enrolls with the token and saves its identity. Later starts reuse them. To enroll again, delete `datos/isla/identidad.json` (and `datos/isla/claves/` for new keys) and start with a new token. The new enrollment moves the plan, agenda, findings state and unsent reports of the previous one to `datos/isla/anterior-<time>/`.
2. It keeps a WebSocket open to `<platform>/api/v1/trama/opamp`. When the WebSocket does not connect (a proxy that blocks it, for example), it posts OpAMP over HTTP to the same path every 30 s and on every change, and tries the WebSocket again every 10 minutes. After an error it waits 1 s, doubling up to 60 s; the wait goes back to 1 s after a connection that lasted 60 s. After a 401 or a revocation it tries every 5 minutes and logs that once.
3. It applies each plan the platform sends and saves it in `datos/isla/plan.json`. A plan that does not parse is reported as failed, and the current plan stays. When the platform is unreachable it goes on with the saved plan.
4. It runs each recipe of the plan on its schedule, and each run request once, also after a restart. A recipe that fell behind while the island was stopped runs once.
5. A run finds each connection in the plan's sealed connections, then in the install file, and the recipe in the built-in catalog, then in `recipes_dir`. Then it runs as described in [A run](#a-run) and sends a report to `/api/v1/trama/islands/runs`. Reports the platform did not receive wait in `datos/isla/informes.jsonl` for up to 7 days.
6. With a board server in the plan it opens the runner stream of the sharing server. It declares its usable connections, plus `proyecto` (type `PROJECT`, the tables in `datos/tablas/`) when `serveTables` is true. The stream restarts when the declared connections or the board server change.
7. On the restart command, Ctrl-C or SIGTERM it waits up to 30 s for runs in progress, stops the rest, tells the platform and exits. A second Ctrl-C exits at once.

| Schedule | Runs |
| --- | --- |
| `{"every": "6h"}` | 6 h after the last run started. The first run starts when the plan arrives. |
| `{"at": ["06:00", "18:00"], "timeZone": "America/Santiago"}` | At each local time. A time skipped by a DST change runs one hour later; a time that repeats runs once. |
| `null` | Only on request. |

A recipe never runs twice at once. `limits.concurrentRuns` caps the runs at once. A run longer than `limits.runSeconds` stops with `timeout`.

| Code | Stage | When |
| --- | --- | --- |
| `connection_not_enabled` | `connection` | A role names a connection that is neither in the plan nor in the install file. |
| `connection_unreadable` | `connection` | The sealed connection does not open or does not match its plan entry, or an install connection lacks its secret variable. |
| `recipe_not_found` | `plan` | The recipe is not in the plan, the catalog or `recipes_dir`. |
| `binding_invalid` | `plan` | The roles, parameters or files of the plan entry do not fit the recipe. |
| `file_missing` | `source` | A file of `files` does not exist, or a file source has no file. |
| `source_failed` | `source` | A query or a file load failed. |
| `step_failed` | `step`, `publish` | A step or a table failed, or a step waits for a person to approve its program. |
| `control_failed` | `control` | A control's query failed, or it gave more than 10 000 rows. |
| `timeout` | where it stopped | The run passed `limits.runSeconds`. |
| `internal` | any | No DuckDB, the island stopped during the run, or the findings were not saved or not sent. |

| OpAMP report | Content |
| --- | --- |
| `effective.json` | Plan number; connections with `source` (`plan` or `install`), host and `usable`; recipes and schedules; published tables; `serveTables`; `boardServer` (`connected`, `disconnected` or `none`). |
| Health | Healthy unless the last plan failed. Components: `recetas` (the last run of each recipe ended ok) and, with a board server, `pizarras` (its stream is open). |
| Remote config status | `APPLYING`, then `APPLIED`, or `FAILED` with the reason. |

The log goes to stderr: one line per event, in Spanish, with the UTC time.

### Docker image

| Item | Value |
| --- | --- |
| Image | `ghcr.io/microboxlabs/trama-island`, linux/amd64 and linux/arm64. `latest` from trunk, `X.Y.Z` from the tag `vX.Y.Z`. |
| Entrypoint | `trama-island agent --data /data --previous-data /datos` |
| Volume | `/data` |
| User | `nonroot`, uid 65532 |
| DuckDB | CLI 2.0.1 in `/usr/local/bin/duckdb` |

Build it from the repo root: `docker build -f src-tauri/crates/trama-island/Dockerfile -t trama-island .`

## run and verify

### Config

```toml
project = "/srv/trama/bodega"        # project folder; created when missing
name = "Bodega central"              # "proyecto" in events; default the folder name
duckdb = "/usr/local/bin/duckdb"     # DuckDB CLI 2.0.1; run and verify need it

[connections.erp]
type = "SAP_ODATA"
target = "https://erp.example.com/sap/opu/odata/sap/"
settings = { sapClient = "100" }
credential = { kind = "BASIC", username = "TRAMA", password_env = "SAP_PASSWORD" }

[[recipes]]
id = "pedidos-atrasados"             # a recipe of the catalog built into this binary
connections = { erp = "erp" }        # system role -> connection name
parameters = { desde = "2026-01-01" }
files = { metas = "/srv/trama/metas.xlsx" }   # FILE role -> file loaded on every run

[modulariot]
url = "https://modulariot.example.com"
org = "mi-organizacion"
token_env = "MIOT_TOKEN"             # M2M bearer token
attempts = 5                         # tries per event on 5xx and network errors
```

| Key | Notes |
| --- | --- |
| paths | Relative to the config file's folder; `~/` is the home folder. |
| `connections.<name>` | `type`, `target` and `settings` as in Trama's connections. The name is the connection id the recipes bind. A connection no recipe binds is not opened. |
| `credential` | `kind` and the credential fields. Write each secret field as `<field>_env = "<VARIABLE>"`; a secret written in the file is refused. |
| `recipes.path` | A recipe folder on disk instead of the built-in catalog. |
| `modulariot` | Optional. Without it, findings are kept and sent once it is set. |

Exit codes: 0 when everything worked, 1 when a run or a check failed, 2 when the config or the command line is wrong.

## A run

1. Loads each recipe's sources: queries through the connections, files from `files`.
2. Runs the preparation with the desktop app's engine and publishes the tables in `datos/tablas/`, so the app opens the same project and sees them. A recipe the app installed (listed in `recetas.json`) keeps its board and node ids.
3. Runs each control on the published tables. Each row is an open finding, identified by the control's `key` columns.
4. Sends `trama.hallazgo.abierto` for each new finding and `trama.hallazgo.cerrado` for each finding that disappeared, to `/api/v1/orgs/<org>/integrations/events`. `eventKey` is `<recipe>/<control>/<key>/<abierto_en>/abierto|cerrado`. The agent signs these requests with its own key; `run` uses the `[modulariot]` token.

A recipe that fails keeps its findings: none of its controls run and nothing closes.

| Platform answer | What the island does |
| --- | --- |
| 2xx | Sent. |
| 5xx, network error | Retries with backoff (1 s, doubling), then stops sending for this run. |
| 400, other 4xx | Logs the platform's `error` text and goes on with the next event. |
| 401, 403 | Stops sending for this run: the credential or the organization is wrong. |

An event not sent stays pending with the same `eventKey` and is sent on the next run. A finding that closes before its open event was sent produces no events.

## Files

The agent writes under `--data`; `run` and `verify` write under `project`.

| Path | Content |
| --- | --- |
| `datos/tablas/<table>/` | Published tables, as the desktop app writes them. |
| `datos/isla/estado.json` | Open findings and when each opened, events not sent yet, time of the last run. |
| `datos/isla/ejecuciones.jsonl` | One JSON line per run. `run`: start, seconds, status, rows and bytes per source and table, controls, findings, events, errors. Agent: the run report and every error message. |
| `datos/isla/identidad.json` | Agent: island, organization, service account, key id, platform URL, instance id. |
| `datos/isla/claves/` | Agent: `firma.key` (Ed25519) and `sobre.key` (X25519), mode 0600, folder 0700. |
| `datos/isla/plan.json` | Agent: the last applied plan and sealed connections, and their hash. |
| `datos/isla/agenda.json` | Agent: last slot, last start and last result per recipe; the requests already run. |
| `datos/isla/informes.jsonl` | Agent: run reports not sent yet. |
| `datos/isla/consultas.jsonl` | Agent: one JSON line per board query: `at`, `share`, `board`, `connection`, `request`, `rows`, `ms`, `status` (`ok` or `error`), `error`. |

Run one island per folder, and do not run the same recipe in the desktop app at the same time.

## Try it

From the repo root. `mocks/run.sh` starts the simulators, including the events endpoint on port 18084.

**SQLite and a CSV file** (the test recipe in `tests/fixtures/isla-demo`):

```sh
mkdir -p /tmp/trama-isla
sqlite3 /tmp/trama-isla/inventario.sqlite < src-tauri/crates/trama-island/tests/fixtures/inventario.sql
mocks/run.sh
MIOT_TOKEN=demo-m2m cargo run --manifest-path src-tauri/Cargo.toml -p trama-island -- \
  verify --config src-tauri/crates/trama-island/examples/inventario.toml
```

**SAP, Salesforce and Odoo simulators** (`examples/simuladores.toml` runs `sap-pedido-a-cobro`; add a `[[recipes]]` block for another recipe):

```sh
mocks/run.sh
export SAP_PASSWORD=demo-secret SALESFORCE_SECRET=demo-secret ODOO_API_KEY=demo-secret MIOT_TOKEN=demo-m2m
cargo run --manifest-path src-tauri/Cargo.toml -p trama-island -- \
  verify --config src-tauri/crates/trama-island/examples/simuladores.toml
```

## Tests

| Command | Needs |
| --- | --- |
| `cargo test -p trama-island` | The DuckDB CLI of the desktop app, or `TRAMA_DUCKDB`; the parts that run recipes are skipped without it. The tests play the platform and the sharing server on 127.0.0.1. |
| `TRAMA_TEST_MOCKS=1 cargo test -p trama-island --test simuladores` | `mocks/run.sh` started. Runs a recipe against the simulators and checks its `pruebas/esperado.json`: `TRAMA_TEST_RECIPE=<id>`, or the first recipe of the catalog that reads only simulated systems and files. |

`src/opamp/proto.rs` is generated: run prost-build 0.14.6 `compile_protos(&["proto/opamp/v1/opamp.proto"], &["proto"])` with `protoc` in PATH, and put the `@generated` line on top of its `opamp.proto.v1.rs`.
