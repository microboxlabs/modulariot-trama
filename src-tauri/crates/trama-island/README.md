# trama-island

Runs Trama recipes without the desktop app, once or on a schedule, and sends the findings of their controls to ModularIoT as events. As a runner (`serve`), it runs the queries of shared boards on connections the sharing server cannot reach.

## Commands

| Command | What it does |
| --- | --- |
| `trama-island run --config isla.toml` | One run (same as `--once`). |
| `trama-island run --config isla.toml --every 15m` | A run every 15 minutes (`30s`, `15m`, `1h`; at least 10 s). Ctrl-C or SIGTERM stops after the current run. |
| `trama-island verify --config isla.toml` | One run, then checks each recipe's `pruebas/esperado.json` and prints a table. |
| `trama-island serve --config nodo.toml` | Runs the queries of shared boards for the sharing server until Ctrl-C or SIGTERM. See [Runner](#runner-serve). |

Exit codes of `run` and `verify`: 0 when everything worked, 1 when a run or a check failed, 2 when the config or the command line is wrong.

## Config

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

## A run

1. Loads each recipe's sources: queries through the connections, files from `files`.
2. Runs the preparation with the desktop app's engine and publishes the tables in `datos/tablas/`, so the app opens the same project and sees them. A recipe the app installed (listed in `recetas.json`) keeps its board and node ids.
3. Runs each control on the published tables. Each row is an open finding, identified by the control's `key` columns.
4. Sends `trama.hallazgo.abierto` for each new finding and `trama.hallazgo.cerrado` for each finding that disappeared. `eventKey` is `<recipe>/<control>/<key>/<abierto_en>/abierto|cerrado`.

A recipe that fails keeps its findings: none of its controls run and nothing closes.

| ModularIoT answer | What the island does |
| --- | --- |
| 2xx | Sent. |
| 5xx, network error | Retries with backoff (1 s, doubling), then stops sending for this run. |
| 400, other 4xx | Logs ModularIoT's `error` text and goes on with the next event. |
| 401, 403 | Stops sending for this run: the token or `org` is wrong. |

An event not sent stays pending with the same `eventKey` and is sent on the next run. A finding that closes before its open event was sent produces no events.

## Runner (`serve`)

`serve` keeps a stream open to the sharing server. The server sends it the queries of the owner's shared boards that name its connections; the runner runs each one and posts the rows back. Secrets stay on this computer.

```toml
project = "~/trama-nodo"             # the query log goes to its datos/isla/ folder

[server]
url = "https://trama.example.com"
token_env = "TRAMA_RUNNER_TOKEN"     # the runner's key, shown once when you add the runner in Trama

[connections."<id of the connection in the app>"]
type = "SALESFORCE"
target = "https://example.my.salesforce.com"
settings = { apiVersion = "62.0" }
credential = { kind = "OAUTH2_CLIENT_CREDENTIALS", tokenUrl = "https://example.my.salesforce.com/services/oauth2/token", clientId = "trama", clientSecret_env = "CRM_SECRET" }
```

The desktop app writes this file, without secrets, in Nodos › Agregar nodo.

| Key | Notes |
| --- | --- |
| `server.url` | https; http only to 127.0.0.1 or localhost. |
| `server.token_env` | Environment variable with the runner's key. The file cannot hold the key. |
| `connections.<id>` | 1 to 50. The id is the connection's id in the desktop app. `serve` opens every connection, also those no recipe binds. |
| `duckdb`, `recipes`, `modulariot` | Not used by `serve`. |

| Server event | What the runner does |
| --- | --- |
| `ready` | Prints one line: its name and the connections the server routes to it. |
| `run` | Runs the query and posts the rows or the error. At most 32 at once; more are answered `busy`. A connection not in the file is answered `not_found`. |
| `revoked`, reason `deleted` | Exits with 1: the runner was removed in Trama. |
| `revoked`, reason `replaced` | Exits with 1: another process connected with the same key. |
| `revoked`, reason `shutdown` | Reconnects. |

A network error, a 5xx answer, 90 s without data, or a stream that ends without `revoked` makes the runner reconnect. It waits 1 s, doubling up to 60 s; the wait goes back to 1 s after a stream that lasted 60 s.

Ctrl-C or SIGTERM stops reading the stream and waits up to 30 s for the queries in progress to post their results. A second Ctrl-C exits at once.

| Exit code | When |
| --- | --- |
| 0 | Ctrl-C or SIGTERM. |
| 1 | The server refused the key (401, 403) or the stream (another 4xx), or sent `revoked` with `deleted` or `replaced`. |
| 2 | The config or the command line is wrong, or the key's variable is not set. |

## Files in the project

| Path | Content |
| --- | --- |
| `datos/tablas/<table>/` | Published tables, as the desktop app writes them. |
| `datos/isla/estado.json` | Open findings and when each opened, events not sent yet, time of the last run. |
| `datos/isla/ejecuciones.jsonl` | One JSON line per run: start, seconds, status, rows and bytes read per source, rows and bytes per table, controls, open findings, events sent, failed and pending, errors. |
| `datos/isla/consultas.jsonl` | One JSON line per query `serve` received: `at`, `share`, `board`, `connection`, `request`, `rows`, `ms`, `status` (`ok` or `error`), `error`. `error` also says when the server did not accept the result. |

Run one island per project folder, and do not run the same recipe in the desktop app at the same time.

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
| `cargo test -p trama-island` | The DuckDB CLI of the desktop app, or `TRAMA_DUCKDB`; tests that need it are skipped without it. |
| `cargo test -p trama-island --test nodo` | Nothing: the test plays the sharing server on 127.0.0.1. |
| `TRAMA_TEST_MOCKS=1 cargo test -p trama-island --test simuladores` | `mocks/run.sh` started. Runs a recipe against the simulators and checks its `pruebas/esperado.json`: `TRAMA_TEST_RECIPE=<id>`, or the first recipe of the catalog that reads only simulated systems and files. |
