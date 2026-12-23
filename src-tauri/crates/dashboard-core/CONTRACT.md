# Datasources

A datasource (a connection in Trama) names where data is and which credential opens it.

## Datasource body

Unknown fields are refused.

| Field | Type | Rule |
| --- | --- | --- |
| `name` | string | Required. |
| `type` | string | Required. A type below with `available` true. |
| `isActive` | boolean | Required. |
| `target` | string | `POSTGREST`: https base URL (http only on loopback), no userinfo or fragment. `SAP_ODATA`, `SALESFORCE`, `ODOO`: the same, without a query string. `BIGQUERY`: `project.dataset` or `dataset`. Other types: derived, input ignored. |
| `settings` | object | Database types, `BIGQUERY`, `SAP_ODATA`, `SALESFORCE` and `ODOO`. The type's fields below. |
| `description` | string or `null` | Optional. |
| `credentialRef` | string or `null` | Optional. The credential's kind must be one the type accepts. `SQLITE` takes none. |

The stored datasource adds `id`, `updatedAt` and `settings` with defaults applied.

## Types

| `id` | Fields | Credential kinds | Test | Operations |
| --- | --- | --- | --- | --- |
| `POSTGREST` | `target` | `NONE`, `BEARER`, `API_KEY_HEADER`, `API_KEY_QUERY`, `BASIC`, `CUSTOM_HEADER`, `OAUTH2_CLIENT_CREDENTIALS` | `GET target` | `HTTP_GET` |
| `POSTGRESQL` | `host`, `port` (5432), `database` (required), `tls`, `caCert`, pool fields | `USERNAME_PASSWORD` (required) | connect, `SELECT 1` | `SQL` |
| `MYSQL` | `host`, `port` (3306), `database`, `tls`, `caCert`, pool fields | `USERNAME_PASSWORD` (required) | connect, `SELECT 1` | `SQL` |
| `MARIADB` | `host`, `port` (3306), `database`, `tls`, `caCert`, pool fields | `USERNAME_PASSWORD` (required) | connect, `SELECT 1` | `SQL` |
| `SQLITE` | `path` (absolute) | none | open read-only, read the schema | `SQL` |
| `BIGQUERY` | `target`, `maxBytesBilledGb` | `SERVICE_ACCOUNT`, `BEARER` (required) | token, read the dataset, dry run of `SELECT 1` | `SQL`. See BigQuery request. |
| `SAP_ODATA` | `target`, `sapClient`, `services`, `pageSize` | `BASIC`, `OAUTH2_CLIENT_CREDENTIALS`, `BEARER` (required) | the first listed service, else `target` | `ODATA`, export only. See SAP request. |
| `SALESFORCE` | `target`, `apiVersion` | `OAUTH2_CLIENT_CREDENTIALS`, `BEARER` (required) | `GET limits`, else the API version's resources | `SOQL`. See Salesforce request. |
| `ODOO` | `target`, `database` (required), `api` | `USERNAME_PASSWORD` (required): login and API key | `search_count` of `res.users` | `ODOO`. See Odoo request. |
| `MODULARIOT` | none | none | none | `HTTP_GET`. `builtin`: part of the app, never created or stored. See ModularIoT. |
| `PROJECT` | none | none | none | `SQL`. `builtin`, id `proyecto`: the tables the open project published, run by the app's data engine with the same row, byte and time limits. |
| `SQLSERVER`, `MONGODB`, `REDIS` | — | — | — | Listed with `available: false`; cannot be created. |

A type may set `minRefreshSeconds`, the shortest refresh interval of a board query on it: `BIGQUERY` 300, `SALESFORCE` and `ODOO` 60. The poller raises a shorter interval to it.

`preparationOnly: true` (`SAP_ODATA`): only `export_query` reads rows. `run_query`, `run_operation` and `put_operation` refuse it with `unsupported`, `code` `sap_preparation_only` (SAP API Policy §2.2.2). Test and schema stay allowed.

`registry::TYPES` holds this table; `src/connections/registry.snapshot.json` is its JSON and a test keeps both equal.

## Settings

| Field | Rule |
| --- | --- |
| `host` | Host name or IP address. No scheme, userinfo, path or spaces. |
| `port` | 1 to 65535. |
| `database` | 1 to 128 characters. `ODOO`: required, the database name, 1 to 63 of `A-Z a-z 0-9 _ . -`. |
| `tls` | The engine's TLS mode, table below. Default: full verification. |
| `caCert` | Optional. Absolute path of a PEM file of CA certificates, read at connect time. Used to check the server certificate instead of the system roots. |
| `path` | Absolute path of an existing SQLite file. |
| `poolMaxConnections` | 1 to 16, default 2. Connections the pool opens at most; also the runs the board starts at once on the connection. |
| `poolAcquireSeconds` | 1 to 120, default 10. Longest wait for a free connection, connecting included. |
| `poolIdleSeconds` | 10 to 3600, default 60. An unused connection closes after this, checked every `min(idle, lifetime)`. |
| `poolLifetimeSeconds` | 60 to 86400, default 1800. A connection older than this closes when it comes back. |
| `maxBytesBilledGb` | `BIGQUERY`. 1 to 100, default 1. Sent as `maximumBytesBilled` (GB × 10^9) with every run. Field section `cost`. |
| `sapClient` | `SAP_ODATA`. Optional. Sent as `sap-client` with every request. |
| `services` | `SAP_ODATA`. Optional field type `list`: 1 to 50 names separated by commas, each up to 256 of `A-Z a-z 0-9 _ - . ; = /`, such as `API_SALES_ORDER_SRV` or `API_OUTBOUND_DELIVERY_SRV;v=0002`. The test and the schema read them. |
| `pageSize` | `SAP_ODATA`. 1 to 5000, default 1000. Rows per request when paging. Field section `paging`. |
| `apiVersion` | `SALESFORCE`. REST API version, default `62.0`: 1 to 3 digits, a dot, 1 or 2 digits. |
| `api` | `ODOO`. `json2` (default; Odoo 19 and later) or `jsonrpc` (Odoo 14 to 18). |

Pool fields are whole numbers in field section `pool`. A datasource stored without them reads the defaults.

Derived `target`: `host:port/database`, `host:port`, or the path.

## TLS modes

| PostgreSQL | MySQL, MariaDB | Behaviour |
| --- | --- | --- |
| `disable` | `disabled` | No TLS. |
| `allow` | — | Tries without TLS, then with TLS. |
| `prefer` | `preferred` | Tries TLS, falls back to no TLS. |
| `require` | `required` | TLS; certificate not checked. |
| `verify-ca` | `verify-ca` | TLS; certificate signed by a trusted CA. |
| `verify-full` (default) | `verify-identity` (default) | TLS; trusted CA and host name. |

Any mode is accepted for any host. `disable`, `allow`, `prefer`, `disabled` and `preferred` can send the password unencrypted; the app warns when the host is not loopback. Values stored before these sets are read as aliases: `verify` is full verification, `require` is `require`/`required`, `disable` is `disable`/`disabled`; reads and writes return the engine's name.

MySQL 8 with `caching_sha2_password` needs TLS or RSA to send the password; Trama has no RSA support, so such a user fails without TLS (stage `config`). Use a TLS mode or a `mysql_native_password` user.

# Credentials

A credential is its own object, kept encrypted under a ref, and any number of datasources may name it.

## Credential body

`kind` plus exactly the kind's fields, each a non-empty string, and an optional `name` (1 to 200 characters; default the ref). On replace, an omitted secret field of the same kind keeps its stored value.

| `kind` | Fields (secret in bold) | Sent as |
| --- | --- | --- |
| `NONE` | — | nothing |
| `USERNAME_PASSWORD` | `username`, **`password`** | database login |
| `BEARER` | **`token`** | `Authorization: Bearer` |
| `CUSTOM_HEADER` | `header`, **`value`** | that header |
| `API_KEY_HEADER` | `header`, **`value`** | that header, only `authorization`, `x-api-key`, `apikey` |
| `API_KEY_QUERY` | `param`, **`value`** | query parameter |
| `BASIC` | `username`, **`password`** | `Authorization: Basic` |
| `OAUTH2_CLIENT_CREDENTIALS` | `tokenUrl`, `clientId`, **`clientSecret`**, `scope` (optional), `clientAuth` (optional, `basic` or `body`) | token from `tokenUrl`, then `Authorization: Bearer` |
| `SERVICE_ACCOUNT` | `projectId`, `clientEmail`, **`privateKey`** | BigQuery: an RS256 assertion (`iss` the client email, scope `https://www.googleapis.com/auth/bigquery`) exchanged at Google's token URL for a token, then `Authorization: Bearer` |
| `SSH_KEY` | `username`, **`privateKey`**, **`passphrase`** (optional) | not used yet |

| Rule | Value |
| --- | --- |
| `CUSTOM_HEADER` names | A header token. Refused: `host`, `content-length`, `content-type`, `transfer-encoding`, `connection`, `keep-alive`, `upgrade`, `te`, `trailer`, `expect`, `cookie`, `set-cookie`, `accept`, `accept-encoding`, `cache-control`, `prefer`, `range`, `origin`, `proxy-*`, `sec-*`. |
| `tokenUrl` | https, or http on loopback. Redirects are not followed. |
| OAuth2 and service-account tokens | Kept in memory until 30 s before `expires_in` (5 minutes without it) or until the credential changes. Never stored. |
| Delete | Refused with `conflict` while a datasource names the ref; the message lists their names. |
| Kind change | Refused when a datasource naming the ref does not accept the new kind. |

## Credential summary

The only shape returned. No secret field ever appears.

| Field | Type |
| --- | --- |
| `ref` | string |
| `name` | string |
| `kind` | string |
| `preview` | string, optional. Last four characters of a secret of 12 or more; a username, client email or client id as is. |
| `fields` | object, optional. The kind's non-secret fields. |
| `updatedAt` | ISO-8601 |
| `health` | Health |

# Status and activity

Kept per datasource and per credential in `datasource_state` and `datasource_activity`.

## Health

| Field | Type | Rule |
| --- | --- | --- |
| `state` | `active`, `untested` or `failing` | From the last test or run that reached a conclusion. A run failing at `query`, `http` or `limit` still counts as reached. A credential turns `failing` only on an `auth` failure. |
| `lastTestAt`, `lastTestOk` | ISO-8601, boolean | Optional. |
| `lastUsedAt`, `lastUsedBy`, `lastUsedBoard` | ISO-8601, string, string | Optional. `lastUsedBy` is `usuario` or the AI app's name. |
| `useCount` | integer | Runs. |
| `lastError` | Problem | Optional. |

## Problem

| Field | Type | Rule |
| --- | --- | --- |
| `at` | ISO-8601 | |
| `stage` | `config`, `credential`, `dns`, `tcp`, `tls`, `auth`, `http`, `query`, `limit` or `timeout` | |
| `message` | string | Fixed text. |
| `code` | string | Optional. SQLSTATE, MySQL error number, SQLite extended code or OAuth `error`. |
| `status` | integer | Optional. HTTP status. |
| `detail` | string | Optional. The engine's error text with known secrets, URL userinfo and URL query strings removed, at most 1,000 characters. Never an HTTP body. |
| `operation` | string | Optional. Operation name. |

## Event

The last 50 per datasource or credential, newest first.

| Field | Type |
| --- | --- |
| `at` | ISO-8601 |
| `event` | `created`, `updated`, `test`, `run` or `token` |
| `by`, `board` | string, optional string |
| `ok` | boolean |
| `operation`, `stage`, `message` | optional |

## Migration

| `user_version` | Change |
| --- | --- |
| 0 → 1 | Adds `datasources.settings`, `datasource_credentials.name` and `public_fields`, and the status tables. A credential named by a datasource is named "Credencial de <datasource name>", others keep the ref. Runs on open, in one transaction. |

# Operations

An operation is a read-only request stored under a datasource. A board's query keeps its own text instead (Query body).

## Operation body

The body that creates or replaces an operation. Unknown fields are refused.

| Field | Type | Rule |
| --- | --- | --- |
| `name` | string | Required. 1 to 200 characters. |
| `kind` | `"HTTP_GET"`, `"SQL"`, `"ODATA"`, `"SOQL"` or `"ODOO"` | Required. Must be the datasource type's operation kind. |
| `description` | string | Optional. |
| `isActive` | boolean | Default `true`. An inactive operation does not run. |
| `path` | string | `HTTP_GET` only, required. Relative to the datasource `target`. Segments of `A-Z a-z 0-9 _ . ~ -`, or a whole segment `{name}` naming a declared string or number parameter; no `..`, `?` or `#`. One leading `/` is dropped. At most 1,024 characters. |
| `rows` | string | `HTTP_GET` only, optional. Dot path to the rows in the answer, 1 to 8 keys of `A-Z a-z 0-9 _ -`. With it the answer is shaped (Shaping). |
| `paging` | object | `HTTP_GET` on `MODULARIOT` only, optional. `{"page", "size", "pageSize", "first"?}`: see Paging. Other connections refuse it with `unsupported`. |
| `statement` | string | `SQL`, `ODATA`, `SOQL` and `ODOO`, required. One statement, at most 20,000 characters, trimmed. `ODATA`, `SOQL` and `ODOO` take no parameters and no isolation other than the default. |
| `parameters` | array of parameter | Default `[]`. At most 100. Names are unique. |
| `isolation` | object | Default `{"credentialScoped": true}`. Or `{"tenantParameter": "<name>"}`, `HTTP_GET` only. |

The stored operation adds `id`, `connectionId` (the datasource id) and `updatedAt` (ISO-8601).

## Parameter

| Field | Type | Rule |
| --- | --- | --- |
| `name` | string | `^[A-Za-z_][A-Za-z0-9_]{0,127}$` |
| `type` | `"string"`, `"number"` or `"boolean"` | Required. |
| `required` | boolean | Default `false`. The run fails when the value is missing. |
| `const` | value of `type` | Optional. Always sent. A run that sends another value fails. |

String values have at most 2,048 characters.

## Isolation

| Value | Effect |
| --- | --- |
| `{"credentialScoped": true}` | The credential can read only this tenant's data. |
| `{"tenantParameter": "p_org"}` | The tenant id is sent as query parameter `p_org`. No parameter may use that name. |

## Ids

| Id | Rule |
| --- | --- |
| Operation id | 1 to 128 of `A-Z a-z 0-9 _ . -`, starting with a letter or digit. Chosen by the caller, or a random UUID. |
| Operations per datasource | At most 100. |

Removing a datasource removes its operations.

## Request

| Part | Value |
| --- | --- |
| Method | `GET` |
| URL | `target` + `path` segments + one query pair per sent parameter not used in the path, in declaration order, then the tenant parameter. Values are URL-encoded. `target` must have no query string. |
| Path parameters | A `{name}` segment takes the parameter's value as one URL-encoded segment: 1 to 256 characters, not `.` or `..`, without `/`, `\` or control characters, else `invalid`. The value is required. |
| Headers | `accept: application/json`, `cache-control: no-store`, `prefer: count=exact`, plus the credential's header. |
| Credential headers | `API_KEY_HEADER`: only `authorization`, `x-api-key` and `apikey`; any other name fails the run. `CUSTOM_HEADER`: any name the credential rules allow. |
| Credential query parameter | `API_KEY_QUERY` adds its parameter. A clash with an operation parameter fails the run. |
| Redirects | Not followed. A 3xx fails the run. |


## SQL request

| Part | Value |
| --- | --- |
| Connection | Runs and schema reads take one from the datasource's pool, opened on first use with no connection kept open (`min 0`) and checked before each use. A test opens a new one and closes it. PostgreSQL ignores `~/.pgpass`; `PGHOSTADDR` in the environment fails the run. |
| Pool | One per datasource, in memory. Closed and opened again on the next run when the datasource or its credential is saved or removed, when a run fails at stage `dns`, `tcp`, `tls`, `auth` or `config`, and closed on exit. A connection goes back only after the transaction ended; after a timeout, a row or size limit, or an error without an engine code it is closed instead. |
| Read-only | PostgreSQL: `START TRANSACTION READ ONLY` and `SET LOCAL statement_timeout`. MySQL and MariaDB: `SET SESSION TRANSACTION READ ONLY`, the session statement timeout (`max_execution_time` / `max_statement_time`), then `START TRANSACTION READ ONLY`, set again on every run. Ends with `ROLLBACK`. SQLite: opened `SQLITE_OPEN_READ_ONLY`, `PRAGMA query_only`, no `ATTACH`, and a statement SQLite reports as writing is refused. |
| One statement | PostgreSQL and MySQL prepare the statement, which refuses a second one. SQLite refuses a tail after the first. |
| Parameters | Bound in declaration order as driver parameters: `$1, $2…` (PostgreSQL), `?` (MySQL, MariaDB), `?1, ?2…` or `?` (SQLite); by name as `@name` on BigQuery. A missing optional parameter binds `NULL`. Numbers bind as 64-bit integers when whole, else as doubles; PostgreSQL may need a cast, such as `$1::date`. |

## SQL values

| Column type | JSON |
| --- | --- |
| Booleans | `true` / `false` |
| Integers, floats | number. Non-finite floats as text. |
| `NUMERIC`, `DECIMAL` | text, exact |
| Text, enums, `UUID` | text |
| `DATE`, `TIME` | `2026-01-02`, `03:04:05` |
| `TIMESTAMP`, `DATETIME` | `2026-01-02T03:04:05`, no zone |
| `TIMESTAMPTZ`, MySQL `TIMESTAMP` | `2026-01-02T03:04:05Z`, UTC |
| `JSON`, `JSONB` | its text |
| PostgreSQL arrays of the above | list |
| Bytes and other types | refused; cast in the statement, such as `col::text` |

Two columns with the same name are refused; alias them.

## BigQuery request

| Part | Value |
| --- | --- |
| Hosts | `https://bigquery.googleapis.com` and `https://oauth2.googleapis.com/token`. Fixed; no stored field changes them. |
| Project | From `target` (`project.dataset`), or the service account's `projectId` when `target` is a dataset alone. A bearer token needs `project.dataset`, else `invalid` at stage `config`. |
| Read-only | Before the first run of a statement on a connection, a dry run (`jobs.insert`, `dryRun`) must report `statementType` `SELECT`; anything else is `upstream` at stage `query` with the type as `code`. Accepted statements are kept in memory per connection version, at most 512. |
| Run | `jobs.query`: GoogleSQL, the connection's dataset as `defaultDataset`, `useQueryCache`, `maximumBytesBilled`, `jobTimeoutMs` and `timeoutMs` from the time limit, `maxResults` one over the row limit, `formatOptions.useInt64Timestamp`. An incomplete job is polled with `jobs.getQueryResults`, pages read with `pageToken`. At the time limit the job is cancelled (`jobs.cancel`) and the run fails with stage `timeout`. |
| Parameters | `parameterMode` `NAMED`. `string` STRING, `boolean` BOOL, `number` INT64 when whole, else FLOAT64. A missing optional parameter binds a NULL of that type. |
| Running at once | 4 board queries per connection. |
| Schema | `INFORMATION_SCHEMA.TABLES` and `COLUMNS` of the connection's dataset, then of the project's other datasets from `datasets.list` (at most 50), each a schema. A failing other dataset is left out. |
| Test | Token, `datasets.get` of the dataset (404: stage `config`), dry run of `SELECT 1`. |

| BigQuery answer | Error |
| --- | --- |
| reason `bytesBilledLimitExceeded` | `limit`, stage `limit`: the query would bill more than the connection's cap |
| reason `quotaExceeded`, `rateLimitExceeded`, `jobRateLimitExceeded` | `busy` |
| reason `timeout`, `stopped` | `limit`, stage `timeout` |
| 401, 403 | `upstream`, stage `auth` |
| 400, 404 | `upstream`, stage `query`; `detail` BigQuery's message, `position` from its `[line:column]` |
| Token service refusal | `credential`, stage `auth`, `code` the OAuth `error`; an unreadable private key is stage `credential` |

| BigQuery type | JSON |
| --- | --- |
| INT64 | number within ±(2^53 − 1), else text |
| FLOAT64, BOOL | number, boolean |
| NUMERIC, BIGNUMERIC, DATE, DATETIME, TIME, STRING, JSON, GEOGRAPHY | text |
| TIMESTAMP | ISO-8601 UTC text |
| ARRAY of scalars | list |
| STRUCT | one column per field, `column.field`; a field holding a struct or array is its JSON text |
| ARRAY of STRUCT, deeper values | JSON text, `null` over 2,048 characters |
| BYTES | refused; cast it, such as `TO_BASE64(col)` |

## SAP request

`SAP_ODATA` reads OData v2 and v4 services of SAP Gateway. Only `export_query` reads rows (see Types).

| Part | Value |
| --- | --- |
| Statement | `<service>/<entity set or path>[?<options>]`, relative to `target`. The service is the longest name of `services` the path starts with; otherwise the segments before the first one with `(`, or all but the last. |
| Options | `$select`, `$filter`, `$orderby`, `$top`, `$skip`, `$expand`, `$search`, `$apply`, `$count`, `$inlinecount`, and custom names of `A-Z a-z 0-9 - _`. `$format`, `sap-client` and `sap-ds-debug` are refused. `$top` and `$skip` are whole numbers. Values are percent-decoded and sent encoded: write `&` inside a value as `%26`. |
| Request | `GET`, `accept: application/json`, `$format=json`, `sap-client`. A 401 with an OAuth2 credential renews the token once. Redirects are not followed. |
| Metadata | `<service>/$metadata`, read before the first export and kept 10 minutes per connection version; at most 16 MiB. It gives the columns and their types. An entity set it does not list fails at stage `query`, `detail` naming the sets. |
| Paging | Windows of `$top` = `pageSize` and `$skip`, inside the statement's own `$top` and `$skip`, ordered by the entity keys when the statement has no `$orderby`. Each window follows `__next` (v2) and `@odata.nextLink` (v4); a link to another host is read from `target`'s host. A window shorter than its `$top` ends the read. |
| End | No more rows, `max_rows` (`cut: true`), or the time limit. A page is at most 64 MiB. |
| Columns | `$select`, else the entity type's properties plus each expanded navigation; with `$apply`, the keys of the first row. `__metadata`, `@odata` annotations and deferred navigation are dropped. |

| EDM type | Column | Value |
| --- | --- | --- |
| `Edm.Byte`, `SByte`, `Int16`, `Int32`, `Int64` | integer | `Int64` sent as text is read as an integer |
| `Edm.Decimal`, `Double`, `Single` | number | v2 sends them as text |
| `Edm.Boolean` | boolean | |
| `Edm.Date`; `Edm.DateTime` with `sap:display-format="Date"` | date | |
| `Edm.DateTime`, `Edm.DateTimeOffset` | datetime | `/Date(ms)/` and `/Date(ms±hhmm)/` are UTC milliseconds; v4 sends ISO text |
| `Edm.Time`, `Edm.TimeOfDay` | text | `PT12H30M00S` becomes `12:30:00` |
| `Edm.String`, `Edm.Guid`, others | text | |
| Expanded navigation | text | its JSON without metadata |

A value that does not parse as its type is `null`.

| SAP answer | Error |
| --- | --- |
| 400 | `upstream`, stage `query` |
| 403 or 404 with code `/IWFND/MED/170` | `upstream`, stage `query`; on the test, stage `config`. The message names the inactive service and transaction `/IWFND/MAINT_SERVICE` |
| 401, 403 | `upstream`, stage `auth` |
| 404 | `upstream`, stage `query`; on the test, stage `config` |
| 429 | `busy` |
| Other | `upstream`, stage `http` |

`code` is SAP's error code and `detail` its message, from the v2 or v4 JSON error or the XML error.

| Part | Value |
| --- | --- |
| Test | With `services`: `GET <first service>/`. Without: `GET target`, which fails only on 401 and 5xx. |
| Schema | One schema per listed service: its entity sets as tables, their properties as columns with the EDM type and `sap:label`. Without `services`: `unsupported`. |

## Salesforce request

`SALESFORCE` reads SOQL through the REST API with `export_query`, `run_query` and `run_operation`.

| Part | Value |
| --- | --- |
| Statement | One SOQL `SELECT`, sent as written. |
| Request | `GET <target>/services/data/v<apiVersion>/query?q=<statement>`, `accept: application/json`. A 401 with an OAuth2 credential renews the token once. Redirects are not followed. |
| Paging | Follows `nextRecordsUrl` until `done`. A link to another host is read from `target`'s host. |
| End | No more records, `max_rows` (`cut: true`), or the time limit. A page is at most 64 MiB in an export and 4 × `max_bytes` in a run. |
| Columns | The SELECT list in order, spelled as Salesforce spells the fields. A relationship field is one column, such as `Account.Owner.Name`; a `null` relationship gives `null` in its columns. `attributes` is dropped. A subquery is one column holding its records as JSON text. `FIELDS(ALL)`, `FIELDS(STANDARD)` and `FIELDS(CUSTOM)` give the object's fields. `SELECT COUNT() …` gives one row with the column `count`. |
| Aggregates | With an aggregate function or `GROUP BY`, the columns are the keys of the first row: the alias, `exprN`, or the field's last name. |
| Types | From `sobjects/<object>/describe` of the queried object and of each object a relationship path goes through, kept 10 minutes per connection version; at most 20 descriptions per read. Columns of `TYPEOF` and of statements this reader does not follow are typed by their first non-null value. |

| Salesforce type | Column | Value |
| --- | --- | --- |
| `boolean` | boolean | |
| `int`, `long` | integer | |
| `double`, `currency`, `percent` | number | |
| `date` | date | |
| `datetime` | datetime | `2025-01-02T03:04:05.000+0000` becomes UTC |
| `time` | text | `10:30:00.000Z` becomes `10:30:00` |
| `address`, `location` | text | JSON |
| Others | text | |
| `COUNT`, `COUNT_DISTINCT`, `CALENDAR_YEAR` and the other date functions | integer | |
| `SUM`, `AVG`, `convertCurrency` | number | |
| `MIN`, `MAX` | the field's type | |
| `DAY_ONLY` | date | |
| `toLabel`, `FORMAT` | text | |

A value that does not parse as its type is `null`.

| Salesforce answer | Error |
| --- | --- |
| 400 | `upstream`, stage `query`; `position` from `ERROR at Row:R:Column:C` |
| 401 | `upstream`, stage `auth` |
| 403 with `REQUEST_LIMIT_EXCEEDED`, 429 | `busy` |
| 403 | `upstream`, stage `auth` |
| 404 on `query`, `limits` or `sobjects` | `upstream`, stage `config`: no such API version at `target` |
| 414, 431 | `upstream`, stage `query` |
| Other | `upstream`, stage `http` |

`code` is Salesforce's `errorCode` and `detail` its `message`.

| Part | Value |
| --- | --- |
| Test | `GET limits`; the message gives the API requests left today. Without the permission to read limits (403), `GET` of the API version's resources. |
| Schema | One schema, `sobjects`: the queryable objects with their fields (name, Salesforce type, label; a reference adds its relationship name and target objects). Common sales objects come first, then custom objects (`__c`), then the rest, while the caps and the 20-second limit allow. |

## Odoo request

`ODOO` reads models with `search_read` through Odoo's external API with `export_query`, `run_query` and `run_operation`.

| Part | Value |
| --- | --- |
| Statement | JSON: `{"model": "sale.order", "fields": ["name", "partner_id"], "domain": [["state", "=", "sale"]], "order": "date_order desc", "limit": 1000, "context": {"lang": "es_CL"}}`. `model` and `fields` (field names, at least one) are required; other keys are refused. `domain` is Odoo's domain, sent as written. `limit` caps the rows read. |
| `json2` | `POST <target>/json/2/<model>/<method>` with `Authorization: bearer <API key>` and `X-Odoo-Database: <database>`; the arguments are named in the JSON body. |
| `jsonrpc` | `POST <target>/jsonrpc`. `common.authenticate(database, login, API key, {})` gives the user id, kept 10 minutes per connection and credential version; then `object.execute_kw(database, uid, API key, model, method, [domain], {…})`. |
| Order | The statement's `order` with `, id` added when it has no `id` term; `id` without one. |
| Paging | 2000 rows per request. With the order `id`: the next page adds `["id", ">", <last id>]` to the domain. Other orders: `offset`. |
| End | A short page, `limit`, `max_rows` (`cut: true`), or the time limit. A page is at most 64 MiB in an export and 4 × `max_bytes` in a run. Redirects are not followed. |
| Columns | `id`, then `fields` in order. A `many2one` field gives two columns: `<field>` (the id) and `<field>.name` (the display name). |
| Types | From `fields_get` of the model (attributes `type`, `string`, `relation`), kept 10 minutes per connection version. A field `fields_get` does not list is an error before the read. |

| Odoo type | Column | Value |
| --- | --- | --- |
| `integer`, `many2one_reference` | integer | |
| `float`, `monetary` | number | |
| `boolean` | boolean | `false` stays `false` |
| `date` | date | |
| `datetime` | datetime | Odoo's UTC `YYYY-MM-DD HH:MM:SS` |
| `many2one` | integer and text | `[id, display name]` |
| `one2many`, `many2many` | text | The ids as JSON, such as `[4,7]` |
| Others | text | Lists and objects as JSON |

Odoo's `false` in a field that is not boolean is `null`.

| Odoo answer | Error |
| --- | --- |
| `odoo.exceptions.AccessDenied`, `werkzeug.exceptions.Unauthorized`, 401; `authenticate` gives `false` | `upstream`, stage `auth` |
| `odoo.exceptions.AccessError`, 403 | `upstream`, stage `auth` |
| `UserError`, `ValidationError`, `MissingError`, `ValueError`, `TypeError`, `KeyError`, `AttributeError`, `NotFound`, `BadRequest`, `UnprocessableEntity`; 400, 404 or 422 with a JSON body | `upstream`, stage `query` |
| `psycopg2.OperationalError` saying the database does not exist; `json2` 404 page "No database is selected" | `upstream`, stage `config`: no such database |
| `json2` 404 page otherwise; `jsonrpc` 404 | `upstream`, stage `config`: no such API at `target` |
| 429 | `busy` |
| Other | `upstream`, stage `http` |

`code` is the exception's `name` and `detail` its `message`. JSON-2 answers errors with their HTTP status; JSON-RPC answers them with 200 and `error.data`.

| Part | Value |
| --- | --- |
| Test | Over `jsonrpc`, `authenticate`. Then `search_count` of `res.users`; the message gives the active users. |
| Schema | One schema named after the database: the models `ir.model` lists, but transient ones, with their fields (name, Odoo type, label; a relational field adds its model). Common models come first, then the rest by name, while the caps and the 20-second limit allow. Without read access to `ir.model`, the common models that exist. |

## Query body

A query is an operation that is not stored: a board keeps its text and runs it with `Store::run_query`. Unknown fields are refused.

| Field | Type | Rule |
| --- | --- | --- |
| `kind` | `"HTTP_GET"`, `"SQL"`, `"ODATA"`, `"SOQL"` or `"ODOO"` | Required. Must be the datasource type's operation kind. |
| `title` | string | Optional. The name in activity events; default `Consulta de pizarra`. 1 to 200 characters after trimming. |
| `path` | string | As in the operation body. |
| `statement` | string | As in the operation body. |
| `parameters` | array of parameter | As in the operation body. |

A query is active and has the default isolation. Its run takes the same run input and has the same request, limits, errors and records as a stored operation's run.

## Run input

| Field | Type | Rule |
| --- | --- | --- |
| `parameters` | object or `null` | Only declared names. Parameters with `const` may be omitted. |

## Result

`{"rows": [ {column: value, …}, … ]}`. The target must answer 2xx (not 206) with a JSON array of objects, or, shaped, as below.

## Shaping

Applies to queries with `rows` and to every `MODULARIOT` query. PostgREST queries without `rows` are not shaped.

| Step | Rule |
| --- | --- |
| Rows | The value at the `rows` path, or the whole answer. An object is one row; `null` is no rows; a missing key or any other value is `upstream`. |
| Objects | A column holding an object becomes one column per field, `column.field`. |
| Deeper values | An object below that, or a list holding objects or lists or over 100 items, becomes its JSON text; `null` when the text is over 2,048 characters. |
| Geometries | A GeoJSON geometry (`type` Point, MultiPoint, LineString, MultiLineString, Polygon or MultiPolygon, with `coordinates`), as a column or a field, stays one column: its `type` and `coordinates` as JSON text, coordinates rounded to 6 decimals, `null` over 65,536 characters. |
| Points | A text column that is a hex WKB or EWKB 2D point also gives `column.lon` and `column.lat`. |

Limits apply to the shaped rows.

| Limit | Value |
| --- | --- |
| Time | 20 seconds by default, up to 120 (`RunLimits.timeout`), request and body (SQL: the server's statement timeout, plus 5 seconds to connect) |
| Rows | 5,000 |
| Size | 2 MiB of JSON, counted while reading |
| Columns per row | 100 |
| Values | text up to 2,048 characters (a geometry's text up to 65,536), number, boolean, null, or a list of up to 100 of those |
| Running at once | 8 per store |
| `content-range` | When present, must be `0-(n-1)/n` or `*/0` |

## ModularIoT

`Store::run_platform_query` runs a query body with a `platform::Session`: the API base URL, the person's token and the active organisation slug, given for that run and never stored.

| Part | Value |
| --- | --- |
| URL | `<api base>/api/v1/orgs/<organisation>/<path>`, then the query pairs. The organisation comes from the session only. |
| API base | https, or http on loopback; no userinfo, query or fragment. |
| Header | `Authorization: Bearer <token>`. |
| No session | `credential`, stage `credential`. |
| 401 | `credential`, stage `auth`, status 401. |
| 403 | `upstream`, stage `auth`, status 403: no permission in the organisation. |
| 404 | `upstream`, stage `http`, status 404. |
| 403 on `places/…` | As 403, with a message that names the organisation's places. |
| Records | Under connection id `modulariot`, as other runs. |
| Restricted store | Refused with `unsupported`. |

### Paging

A query with `paging` reads several pages in one run and returns their rows in order.

| Rule | Value |
| --- | --- |
| Request | The query pairs, then `<page>=<n>&<size>=<pageSize>`, for n = `first` (0 or 1, default 0), `first + 1`, … |
| Names | `page` and `size` are parameter names, different, and not declared by the query. |
| `pageSize` | 1 to 5,000. |
| Stop | At the first page with fewer than `pageSize` rows. |
| Pages | At most 10; a tenth full page fails the run with `limit`. |
| Rows | All pages within the row limit. |
| Size | Each page within the size limit; all pages within 4 times it (8 MiB by default). |
| Time | One time limit for all pages. |

## Restricted store

`Store::restrict(policy)` is for a store that runs connections other people uploaded, such as the sharing server.

| Rule | Value |
| --- | --- |
| Addresses | Before each run, test and schema read, the host of the connection (and the `tokenUrl` of an OAuth2 credential) is resolved; any address the policy refuses fails the run with `invalid`, stage `dns`. `net::is_public` refuses loopback, private, link-local, CGNAT, unspecified, broadcast, multicast and documentation ranges. |
| HTTP | Names are resolved by the policy for each request, so a name that later resolves to a refused address is not connected to. |
| SQL | sqlx resolves the name again when it connects; the check and the connection can see different answers. |
| SQLite | Refused with `unsupported`, stage `config`. |
| `caCert` | Refused with `invalid`, stage `config`. |
| Runs at once | `Store::set_max_running(n)` replaces the limit of 8. |

## Errors

| `kind` | Meaning |
| --- | --- |
| `invalid` | The body or the run parameters are wrong. |
| `not_found` | No such datasource or operation. |
| `inactive` | The datasource or the operation is off. |
| `unsupported` | The datasource type cannot run operations here. |
| `credential` | The named credential is missing or cannot be sent. |
| `upstream` | The target refused, redirected, or did not answer rows. `status` holds its HTTP status, `stage` where it failed. |
| `limit` | A row, size or column limit was exceeded (stage `limit`), or the time limit (stage `timeout`, with the engine's code when the server stopped the statement). |
| `busy` | 8 runs are already in progress, or every connection of the pool stayed in use for `poolAcquireSeconds`. Not recorded as a use. A pool that cannot open a connection in that time is `upstream` at stage `tcp`. |
| `conflict` | The credential is still named by datasources. |

Messages never contain the credential or the body the target sent. A database's own error text goes in `detail`, with secrets removed.
