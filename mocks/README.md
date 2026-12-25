# Local simulators

Local simulators of Salesforce, SAP S/4HANA, Odoo and the ModularIoT events intake. Trama's connections and the recipe tests read from them. They need Python 3.12 or newer and nothing else.

## Start and stop

```sh
mocks/run.sh              # start the four simulators (same as: mocks/run.sh start)
mocks/run.sh status
mocks/run.sh stop
mocks/run.sh restart
mocks/run.sh --data DIR   # serve another data folder
```

`start` waits until every simulator answers, then prints the addresses and credentials. Logs, pids and the received events go to `mocks/.estado/`.

The data in `mocks/datos/` is generated, not committed. When `mocks/datos/<system>/schema.json` is missing, `start` runs the generator first and prints `Generando datos de prueba (una vez)…`. It takes about 4 seconds and writes about 113 MB. Its output goes to `mocks/.estado/generar.log`. To generate the data again, run it from the repository root:

```sh
python3 mocks/generar/generar.py
```

With `--data DIR`, a system whose folder has no `schema.json` serves the small test data in `mocks/tests/fixtures/<system>/`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MOCKS_DATA` | `mocks/datos` | Data folder, same as `--data` |
| `MOCKS_STATE` | `mocks/.estado` | Logs, pids and `eventos.jsonl` |
| `MOCKS_SALESFORCE_PORT`, `MOCKS_SAP_PORT`, `MOCKS_ODOO_PORT`, `MOCKS_EVENTS_PORT` | 18081 to 18084 | Ports |
| `MOCKS_NOW` | the clock | Fixed current time for SOQL date literals, ISO 8601 |
| `PYTHON` | `python3` | Interpreter |

To run one simulator with other options, start it by hand. `--help` lists the options of each one.

```sh
PYTHONPATH=mocks python3 -m servers.odoo --data mocks/datos/odoo --version 17.0
```

## Addresses and credentials

| System | Address | Credentials |
| --- | --- | --- |
| Salesforce | `http://127.0.0.1:18081` | OAuth client credentials: client id `trama-demo`, secret `demo-secret` |
| SAP | `http://127.0.0.1:18082/sap/opu/odata/sap/` | Basic `TRAMA_DEMO` / `demo-secret`, `sap-client` 100 |
| Odoo | `http://127.0.0.1:18083` | Database `demo`, login `demo@example.com`, API key `demo-secret` |
| ModularIoT events | `http://127.0.0.1:18084` | `Authorization: Bearer demo-m2m` |

`mocks/conexiones-demo.json` has the SAP, Salesforce and Odoo connections in Trama's format.

## Data

Each system folder has a `schema.json` and one JSON Lines file per object. The fixtures in `mocks/tests/fixtures/` are small examples of each format.

| System | Records file | Notes |
| --- | --- | --- |
| SAP | `<SERVICE>__<EntitySet>.jsonl` | A service with `"version": 4` is served as OData V4. A versioned service keeps its suffix: `API_X_SRV;v=0002`. |
| Salesforce | `<Object>.jsonl` | |
| Odoo | `<model>.jsonl` | many2one as an id, x2many as a list of ids, empty values as `null`. A model's `"order"` sets its default sort; without it the sort is `id`. |

## Salesforce REST

Implemented:
- `POST /services/oauth2/token` with `grant_type=client_credentials`, in the form body or a Basic header. A token lasts 2 hours (`--token-ttl`). `POST /services/oauth2/revoke`.
- `/services/data` lists versions 31.0 to 62.0. Each version serves its resource list and `/limits`. Every API answer has `Sforce-Limit-Info`.
- `/id/<org>/<user>` returns the identity of the integration user.
- `/sobjects`, `/sobjects/<Object>`, `/sobjects/<Object>/describe`, and `/sobjects/<Object>/<Id>?fields=…` with 15- or 18-character ids.
- `/query?q=` and `/queryAll?q=`. Batches of 2000 records; `Sforce-Query-Options: batchSize=N` sets 200 to 2000. `nextRecordsUrl` points to `/query/<locator>-<offset>`.
- SOQL:
  - Fields with parent paths such as `Account.Owner.Name`.
  - `COUNT()`, and `COUNT`, `COUNT_DISTINCT`, `SUM`, `AVG`, `MIN`, `MAX` with aliases and `GROUP BY`.
  - `WHERE` with `AND`, `OR`, `NOT`, comparisons, `LIKE`, `IN`, `NOT IN`, `INCLUDES`, `EXCLUDES`, date and datetime values, and date literals such as `LAST_N_DAYS:30`.
  - `ORDER BY … NULLS FIRST|LAST`, `LIMIT`, `OFFSET` up to 2000. `FOR VIEW|REFERENCE|UPDATE` is accepted and ignored.
- Errors with Salesforce's codes: `MALFORMED_QUERY`, `INVALID_FIELD`, `INVALID_TYPE`, `INVALID_SESSION_ID`, `INVALID_QUERY_LOCATOR`, `NOT_FOUND`. Query errors show the row and column.

Not implemented: other OAuth flows, writes, Bulk API, Composite, child subqueries, semi-joins (`IN (SELECT …)`), `TYPEOF`, `HAVING`, `USING SCOPE`, `toLabel`, `FORMAT`, `convertCurrency`, date functions in `GROUP BY`. `queryAll` returns the same records as `query`.

## SAP S/4HANA OData

Implemented:
- Services under `/sap/opu/odata/sap/<SERVICE>/`, with or without a version (`API_X_SRV;v=0002`). The catalog is at `/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/ServiceCollection`.
- Basic logon with `sap-client` in the query or a header. Wrong credentials or client: 401, an HTML page and a Basic challenge. `X-CSRF-Token: Fetch` returns a token.
- Service document, `$metadata` (EDMX with `sap:` annotations), entity sets, entities by key (also composite keys), `/$count`, `/<Property>` and `/<Property>/$value`.
- OData V2: Atom XML by default, JSON with `$format=json` or `Accept: application/json`. Dates as `"\/Date(ms)\/"`, decimals as strings padded to the property's scale.
- `$filter`, `$select`, `$orderby`, `$top`, `$skip`, `$inlinecount=allpages`. Pages of 5000 rows (`--page-size`) with `__next`. A `__next` link drops `$skip`, asks for the remaining `$top`, and carries the absolute offset in `$skiptoken`.
- OData V4: `value`, `@odata.count`, `@odata.nextLink` relative to the service, `$count=true`, and `IEEE754Compatible=true`.
- `$filter` operators and functions:
  - `eq ne gt ge lt le`, `and or not`, `add sub mul div mod`, and `in` in V4.
  - V2 literals `datetime'…'`, `datetimeoffset'…'`, `guid'…'` and `…M` decimals. V4 literals.
  - Functions `substringof` (V2, ignores case), `contains` (V4), `startswith`, `endswith`, `length`, `indexof`, `substring`, `trim`, `concat`, `year` to `second`, `round`, `floor`, `ceiling`.
  - `toupper` and `tolower` are rejected in V2, as SAP does.
- Errors in SAP Gateway's JSON or XML format, with SAP's codes:

| Case | Status | Code |
| --- | --- | --- |
| Unknown service | 403 | `/IWFND/MED/170` |
| Unknown entity set | 404 | `005056A509B11EE1B9A8FEC11C21D78E` |
| Key not found | 404 | `/IWBEP/CM_MGW_RT/020` |
| Invalid `$filter` | 400 | `005056A509B11EE1BB8AF4A65EC3CA20` |
| Paging options on one entity | 400 | `005056A509B11EE1B9A8FEC11C23378E` |

Not implemented: `$expand` and navigation properties (400), `$batch`, writes, function imports, `etag`, `$search` (ignored). Amounts are padded to the property's scale, not to the currency's decimals. Text, number and boolean values that are `null` in the data are returned as `null`; SAP would return their initial value.

## Odoo external API

Odoo 19.0 by default. Start it by hand with `--version 17.0` or `--version 18.0` for those versions.

Implemented:
- JSON-RPC at `POST /jsonrpc`: `common.version`, `common.login`, `common.authenticate`, `db.list`, `db.server_version`, `object.execute_kw` and `object.execute`.
- JSON-2 at `POST /json/2/<model>/<method>`, 19.0 only, with `Authorization: Bearer <API key>` and an optional `X-Odoo-Database`.
- `/web/version` and `/json/version`.
- Methods `search`, `search_count`, `search_read`, `read` and `fields_get`, with Odoo's argument names.
- Domains:
  - Every operator of the version, `&`, `|`, `!`, dotted paths, `any`, `not any`, `child_of`, `parent_of` and `=?`.
  - Odoo's rules for empty values in each version.
  - Archived records are left out unless the domain filters on `active` or the context has `active_test: false`.
- Values by field type: many2one as `[id, display_name]`, empty values as `false`, `0` or `0.0`. `order`, `offset` and `limit` as in Odoo.
- Errors with Odoo's names, messages and codes for the version: wrong database, access denied, invalid field, invalid domain, invalid order, wrong arguments.

Not implemented: writes (they return a UserError), `read_group`, `name_search`, `web_search_read`, XML-RPC, web sessions, access rights, translations.

## ModularIoT events

`POST /api/v1/orgs/{org}/integrations/events` with `Authorization: Bearer demo-m2m` and a JSON body `{eventType, scopeKind, scopeKey, eventKey, context}`. The simulator matches each event against the bindings in `mocks/servers/bindings.json`:

| Binding field | Effect |
| --- | --- |
| `id`, `name`, `eventType` | Required. The event's `eventType` must be equal. |
| `scopeKind`, `scopeKey` | Optional. When set, both must be equal to the event's. |
| `matchCondition` | Optional. Dotted path into `context` → expected value. Text comparison, ignoring case. An expected `null` matches a missing path. |
| `enabled` | Optional, `true` by default. |
| `org` | Optional. The binding applies only to that organization. |

Each matching binding creates a job, unless the key `evt:<bindingId>:<eventKey>` was seen before. Without an `eventKey` the key ends in `<scopeKind>:<scopeKey>`.

| Answer | When |
| --- | --- |
| 202 `{"jobIds": [...]}` | At least one job was created |
| 204 | No binding matched, or every match was seen before |
| 400 `{"error": "eventType is required"}` | `eventType` is missing or blank |
| 400, empty body | The body is not valid JSON, or a field has the wrong type |
| 401, empty body | The token is missing or wrong |
| 415 | The content type is not `application/json` |

Other routes:
- `GET /`: a page in Spanish that lists the received events and refreshes every 2 seconds.
- `GET /_events`: every event received, with the bindings it matched and whether each one created a job.
- `DELETE /_events`: clears the list and the seen keys.

Events are kept in `mocks/.estado/eventos.jsonl` and reloaded on start. Changes to `bindings.json` apply without a restart.

## Tests

```sh
python3 -m unittest discover mocks/tests
```

The tests use the fixtures and start each simulator on a free port.
