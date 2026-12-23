# trama-island

Runs Trama recipes without the desktop app, once or on a schedule, and sends the findings of their controls to ModularIoT as events.

## Commands

| Command | What it does |
| --- | --- |
| `trama-island run --config isla.toml` | One run (same as `--once`). |
| `trama-island run --config isla.toml --every 15m` | A run every 15 minutes (`30s`, `15m`, `1h`; at least 10 s). Ctrl-C or SIGTERM stops after the current run. |
| `trama-island verify --config isla.toml` | One run, then checks each recipe's `pruebas/esperado.json` and prints a table. |

Exit codes: 0 when everything worked, 1 when a run or a check failed, 2 when the config or the command line is wrong.

## Config

```toml
project = "/srv/trama/bodega"        # project folder; created when missing
name = "Bodega central"              # "proyecto" in events; default the folder name
duckdb = "/usr/local/bin/duckdb"     # DuckDB CLI 2.0.1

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

## Files in the project

| Path | Content |
| --- | --- |
| `datos/tablas/<table>/` | Published tables, as the desktop app writes them. |
| `datos/isla/estado.json` | Open findings and when each opened, events not sent yet, time of the last run. |
| `datos/isla/ejecuciones.jsonl` | One JSON line per run: start, seconds, status, rows and bytes read per source, rows and bytes per table, controls, open findings, events sent, failed and pending, errors. |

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
| `TRAMA_TEST_MOCKS=1 cargo test -p trama-island --test simuladores` | `mocks/run.sh` started. Runs a recipe against the simulators and checks its `pruebas/esperado.json`: `TRAMA_TEST_RECIPE=<id>`, or the first recipe of the catalog that reads only simulated systems and files. |
