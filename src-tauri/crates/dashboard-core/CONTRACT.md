# Operations

An operation is a read-only request stored under a datasource. A saved query names it with `{connectionId, operationId, parameters}`.

## Operation body

The body that creates or replaces an operation. Unknown fields are refused.

| Field | Type | Rule |
| --- | --- | --- |
| `name` | string | Required. 1 to 200 characters. |
| `kind` | `"HTTP_GET"` | Required. The only kind. |
| `description` | string | Optional. |
| `isActive` | boolean | Default `true`. An inactive operation does not run. |
| `path` | string | Required. Relative to the datasource `target`. Segments of `A-Z a-z 0-9 _ . ~ -`, no `..`, `?` or `#`. One leading `/` is dropped. At most 1,024 characters. |
| `parameters` | array of parameter | Default `[]`. At most 100. Names are unique. |
| `isolation` | object | Default `{"credentialScoped": true}`. Or `{"tenantParameter": "<name>"}`. |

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
| URL | `target` + `path` segments + one query pair per sent parameter, in declaration order, then the tenant parameter. Values are URL-encoded. `target` must have no query string. |
| Headers | `accept: application/json`, `cache-control: no-store`, `prefer: count=exact`, plus the credential's header. |
| Credential headers | Only `authorization`, `x-api-key` and `apikey`. Any other name fails the run. |
| Credential query parameter | `API_KEY_QUERY` adds its parameter. A clash with an operation parameter fails the run. |
| Redirects | Not followed. A 3xx fails the run. |

Datasources of type `BIGQUERY` cannot hold or run `HTTP_GET` operations.

## Run input

| Field | Type | Rule |
| --- | --- | --- |
| `parameters` | object or `null` | Only declared names. Parameters with `const` may be omitted. |

## Result

`{"rows": [ {column: value, …}, … ]}`. The target must answer 2xx (not 206) with a JSON array of objects.

| Limit | Value |
| --- | --- |
| Time | 20 seconds, request and body |
| Rows | 5,000 |
| Size | 2 MiB of JSON, counted while reading |
| Columns per row | 100 |
| Values | text, number, boolean, null, or a list of up to 100 of those |
| Running at once | 8 per store |
| `content-range` | When present, must be `0-(n-1)/n` or `*/0` |

## Errors

| `kind` | Meaning |
| --- | --- |
| `invalid` | The body or the run parameters are wrong. |
| `not_found` | No such datasource or operation. |
| `inactive` | The datasource or the operation is off. |
| `unsupported` | The datasource type cannot run operations here. |
| `credential` | The named credential is missing or cannot be sent. |
| `upstream` | The target refused, redirected, or did not answer rows. `status` holds its HTTP status. |
| `limit` | A time, row, size or column limit was exceeded. |
| `busy` | 8 runs are already in progress. |

Messages never contain the credential or the body the target sent.
