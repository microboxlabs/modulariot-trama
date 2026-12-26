# Sharing server API

`trama-server` stores shared boards, the rows the owner's desktop read for each query, and the connections and credentials it can run itself. Viewers open a board read-only and receive its query updates. Types for the UI are in `src/sharing/contract.ts`; `src/sharing/contract.snapshot.json` holds the tables below that both sides test against.

## Conventions

| Item | Rule |
| --- | --- |
| Bodies | JSON (`content-type: application/json`), except `PUT /api/assets/{name}` (raw image bytes). Unknown fields are refused. |
| Session | `Authorization: Bearer <ID token>`. The desktop app and the web viewer send the ID token of their sign-in. |
| Organisation | `X-Trama-Organization: <platform slug>` with `TRAMA_IDENTITY=platform`. See Organisations. |
| Share id | 22 characters of `0-9A-Za-z`, 128 random bits. The id is not access control. |
| Share URL | `<TRAMA_PUBLIC_BASE_URL>/<shareId>`. |
| Times | ISO-8601 UTC with milliseconds. |
| Errors | `{"error": {"code", "message", "details"?}}`. `message` is Spanish text for the person. |

## Access

| Auth | Who passes |
| --- | --- |
| `none` | Anyone. |
| `session` | A valid token. |
| `owner` | A valid token of the user who published the share. |
| `viewer` | The owner; a user whose verified email is invited (with `platform`: and who is a member of the share's organisation); a user of the owner's tenant who is in an invited team; with `organizacion` or `enlace`, a user of the owner's tenant; with `enlace`, anyone. |
| `runner` | A runner token. See Runners. |
| `dev` | Only exists with `--dev-auth`. |

| `general access` | Meaning |
| --- | --- |
| `solo_yo` | Default. Owner, invited people and members of invited teams. |
| `organizacion` | Also every user whose tenant claim equals the owner's. |
| `enlace` | **Public.** Anyone with the URL, without a session. |

| Viewer role | When |
| --- | --- |
| `propietario` | The owner. |
| `lector` | Invited, member of an invited team, or same tenant on `organizacion`/`enlace`. |
| `publico` | Anyone else on `enlace`. |

On an `enlace` share a missing, expired or invalid token reads as no session. On other shares it answers `401 unauthenticated`. A signed-in user without access gets `403 forbidden`.

## Tokens

| Check | Rule |
| --- | --- |
| Algorithm | RS256 only. `none`, HS*, ES* are refused. The header must carry `kid`. |
| Keys | JWKS from `TRAMA_OIDC_JWKS_URL`, or `jwks_uri` of `<issuer>/.well-known/openid-configuration`. Cached 1 hour, read again on an unknown `kid` at most every 30 s. https only, http on loopback. |
| Claims | `iss` = `TRAMA_OIDC_ISSUER`, `aud` contains one of `TRAMA_OIDC_AUDIENCE` (comma separated client ids), `exp`, `sub` required, `nbf` checked, leeway `TRAMA_OIDC_LEEWAY_SECONDS`. |
| Authorized party | With `TRAMA_OIDC_AUTHORIZED_PARTIES` set: `azp` is one of its values; a token without `azp` must have a single `aud` among them. Unset: `azp` is not checked. |
| Identity | `sub`; with `TRAMA_IDENTITY=claims`, tenant from `TRAMA_OIDC_TENANT_CLAIM` (default `org_id`); email from `TRAMA_OIDC_EMAIL_CLAIM`, lower-cased, used only when `TRAMA_OIDC_EMAIL_VERIFIED_CLAIM` (default `email_verified`) is `true`; name from `TRAMA_OIDC_NAME_CLAIM`; tenant name from `TRAMA_OIDC_TENANT_NAME_CLAIM` (default `org_name`); teams from `TRAMA_OIDC_TEAMS_CLAIM` (default `teams`). |
| Teams claim | `claims` only. A list of team ids, or one id. Each id is trimmed, 1 to 128 characters, no control characters; at most 200 are read. The values must be the ids the directory returns for teams. An empty claim name turns team invitations off. |
| Owner scope | `t:<tenant>:u:<sub>`, or `u:<sub>` without tenant. Uploaded connections, credentials and images belong to this scope. |

## Organisations

`TRAMA_IDENTITY` picks where the tenant and the teams of a caller come from.

| Value | Tenant | Teams |
| --- | --- | --- |
| `claims` | Default. The tenant claim. `X-Trama-Organization` is ignored. | The teams claim. |
| `platform` | The organisation the request names, when the platform says the caller is a member. | The platform's teams of the caller in that organisation. |

With `platform` the server calls the platform at `TRAMA_PLATFORM_URL` with the caller's own token. It holds no platform credential of its own. The platform must accept the ID tokens of every client in `TRAMA_OIDC_AUDIENCE`.

`TRAMA_PLATFORM_URL` is https, or http on loopback. Plain http to any other host needs `TRAMA_PLATFORM_ALLOW_HTTP_HOSTS`:

| Rule | Value |
| --- | --- |
| Entry | A host (`platform-api`, `api.platform.svc`, `api.platform.svc.cluster.local`) or a suffix starting with `.` that ends in `.svc` or `.svc.cluster.local` (`.platform.svc.cluster.local`). Other entries stop the server at start. |
| URL host | A name, not an IP address: one label, or ending in `.svc` or `.svc.cluster.local`, and matched by an entry. |
| Default | Empty: no plain http. |

Trust assumption: callers' tokens cross that hop unencrypted. Use it only when nobody outside the server and the platform can read traffic between their pods: a NetworkPolicy that limits who reaches the platform service, and no shared node network with untrusted workloads. The server logs a warning at start when it uses plain http.

| Request | Organisation |
| --- | --- |
| `session` endpoints | `X-Trama-Organization`. Missing: `400 organization_required`; `/api/me` answers without tenant. Not a member: `403 not_member`. |
| `owner` and `viewer` endpoints | The share's organisation. The header is not needed. |

The header value is a platform slug, `[a-z0-9][a-z0-9-]{1,98}[a-z0-9]`. Reserved slugs such as `_platform` are refused.

Shares belong to the organisation they were published in: the owner scope is `t:<slug>:u:<sub>`. Lists, connections and images are per organisation.

A board has at most one share per user across organisations. Publishing a board the user already published in another organisation answers `409 already_shared` with `details.shareId` and `details.organization`. `GET /api/shares?scope=mine&boardId=` returns that share when the active organisation has none; its `organization` names where it is.

Platform calls:

| Call | Used for | Platform answer read |
| --- | --- | --- |
| `GET /api/v1/orgs/{slug}/me/access` | Membership and teams of the caller | `200 {organization, baseRole, roles, permissions, teams: [{id, name}]}`; `baseRole` null or `403`: not a member. Needs a member. |
| `GET /api/v1/orgs/{slug}/team/members` | Suggestions; checking email invitees | `200 {organization, members: [{userId, email, name, baseRole, status, ...}]}`. Only `status` `ACTIVE`. Needs `members:read` (every base role). |
| `GET /api/v1/orgs/{slug}/team/teams` | Suggestions; checking team invitations | `200 [{id, name, description, source, members: [userId], roles, createdAt}]`. Needs `members:read`. |
| `GET /api/v1/me/scopes` | `GET /api/organizations`; the organisation's display name in `/api/me` | `200 [{organizationId, slug, displayName, ...}]`. |
| `GET /api/v1/orgs/{slug}/products/trama/plan` | Plan limits on publishing and inviting | `200 {status, offer: {code, name}, limits: {sharedBoards, invitedReaders, ...}}`. Needs a member. |

| Platform status | Server answer |
| --- | --- |
| `401` | `401 unauthenticated` |
| `403` with `code` `email_unverified` or `email_not_verified` on `me/scopes` | `403 email_unverified` |
| `403`, `404` on `me/scopes` | No organisations |
| `403`, `404` on `me/access` | Not a member, kept in the cache like a membership |
| `403`, `404` on members or teams, `5xx`, timeout, a body over 4 MiB, invalid JSON | `503 directory_unavailable` |

Requests have a timeout of `TRAMA_PLATFORM_TIMEOUT_SECONDS` and do not follow redirects. Logs name the path and the status, never the token.

Answers are cached per user and organisation for `TRAMA_PLATFORM_CACHE_SECONDS`, refusals too. At most `TRAMA_PLATFORM_CACHE_ENTRIES` memberships are kept. A member who leaves the organisation loses access within that time. Open event streams check the viewer again every quarter of that time (1 to 60 s) and end with `revoked` reason `access`. While the platform cannot be reached, new requests answer `503` and open streams stay open for `TRAMA_PLATFORM_OFFLINE_GRACE_SECONDS` (default 900) after the platform last answered the viewer's membership. Then they end with `expired` reason `unverified`.

On an `enlace` share a viewer whose membership cannot be read opens the board as `publico`.

Invitations with `platform`:

| Invitation | Rule | Error |
| --- | --- | --- |
| Email | An active member of the share's organisation | `422 invitee_not_member`, `details.email`, `details.organization` (name), `details.teamUrl` (`TRAMA_PLATFORM_TEAM_URL`, when set) |
| Team | A platform team id (UUID) of the share's organisation; its platform name is stored | `400 invalid_request`, `details.team` |

People outside the organisation are invited to it in the platform. Without that, `enlace` is the only access for them.

Plan limits with `platform`. The plan is read with the caller's token and kept at most 60 s.

| Plan | Rule | Error |
| --- | --- | --- |
| `status` `NONE` | No new share and no new invitation | `403 plan_required` |
| `limits.sharedBoards` | Shares of the organisation, of all members, after publishing a new board | `403 plan_limit`, `details.limit` `sharedBoards`, `details.allowed`, `details.plan` |
| `limits.invitedReaders` | Distinct people and teams invited to any share of the organisation, after the invitation | `403 plan_limit`, `details.limit` `invitedReaders` |

A null limit is unlimited. A `403` or `404` from the plan endpoint, or an answer without `status`, limits nothing. Publishing a new version, removing invitations and existing shares over the limit are not checked.

## Endpoints

| Method and path | Auth | Success |
| --- | --- | --- |
| `GET /healthz` | none | `200 {"status":"ok"}` |
| `GET /desktop/callback` | none | `200` HTML page. See Desktop sign-in return. |
| `GET /api/info` | none | `200 Info`. `identity` is `claims` or `platform`; `teamUrl` is `TRAMA_PLATFORM_TEAM_URL` or `null`; `platformApiUrl` is `TRAMA_PUBLIC_PLATFORM_URL` or `null`. `login` is `{issuer, clientId, scope}` when `TRAMA_OIDC_VIEWER_CLIENT_ID` is set and dev auth is off, else `null`. See Web viewer sign-in. `allowNetworks` lists `TRAMA_ALLOW_NETWORKS`. |
| `GET /api/me` | session | `200 Identity`. With `platform`, `tenantName` is the platform's display name of the organisation. |
| `GET /api/organizations` | session | `200 {"items": [{"slug", "name"}]}`, by name. `platform`: the caller's organisations from the platform, cached like memberships; `X-Trama-Organization` is not needed; `403 email_unverified` when the platform says the caller's e-mail is not confirmed. `claims`: the token's tenant, or none. |
| `PUT /api/assets/{name}` | session | `201` new, `200` already stored: `{"name","size"}` |
| `POST /api/shares` | session | `201 ShareDetail` |
| `GET /api/shares?scope=mine\|withMe&cursor=&limit=` | session | `200 SharePage` |
| `GET /api/shares/{id}` | owner | `200 ShareDetail` |
| `GET /api/shares/{id}/board` | owner | `200` the current version's document as published |
| `POST /api/shares/{id}/versions` | owner | `201 ShareDetail` |
| `PUT /api/shares/{id}/data` | owner | `200 {"stored": [queryId]}` |
| `PATCH /api/shares/{id}/access` | owner | `200 ShareDetail` |
| `POST /api/shares/{id}/invites` | owner | `200 ShareDetail` |
| `DELETE /api/shares/{id}/invites/{email}` | owner | `200 ShareDetail` |
| `DELETE /api/shares/{id}/teams/{team}` | owner | `200 ShareDetail` |
| `DELETE /api/shares/{id}` | owner | `204` |
| `GET /api/connections` | session | `200 {"items": SharedConnection[]}` |
| `GET /api/directory?q=&limit=` | session | `200 {"items": DirectoryEntry[]}` |
| `POST /api/runners` | session | `201 CreatedRunner` |
| `GET /api/runners` | session | `200 {"items": RunnerSummary[]}` |
| `DELETE /api/runners/{id}` | session | `204` |
| `POST /api/runner/stream` | runner | `200 text/event-stream` |
| `POST /api/runner/jobs/{job}` | runner | `204` |
| `GET /api/view/{id}` | viewer | `200 View` |
| `GET /api/view/{id}/thumbnail` | viewer | `200` image |
| `GET /api/view/{id}/assets/{name}` | viewer | `200` image |
| `POST /api/view/{id}/ticket` | viewer | `200 {"ticket","expiresInSeconds":60}` |
| `GET /api/view/{id}/events[?ticket=]` | viewer | `200 text/event-stream` |
| `POST /api/view/{id}/lookup` | viewer | `200 {"columns", "row", "at"}` |
| `POST /dev/token` | dev | `200 {"accessToken","expiresIn":3600}` |

Shapes are the TypeScript interfaces of the same name in `src/sharing/contract.ts`.

### `PUT /api/assets/{name}`

Upload each image a note uses before publishing. `name` is the desktop's asset name, `<first 32 hex of sha256(bytes)>.<ext>`; the server recomputes it from the bytes and answers `400 invalid_asset` when it differs or the bytes are not PNG, JPEG, GIF, WebP or SVG. At most 10 MiB.

### `POST /api/shares` and `POST /api/shares/{id}/versions`

Body `PublishRequest`:

| Field | Rule |
| --- | --- |
| `board` | A `miot-board` v5 document, at most 4 MiB. Checked again on the server (structure, ids, node and edge references, query fields, refresh 10 to 86 400 s, timeout 5 to 120 s, parameter values match their type, the statement or path passes the dashboard query rules). A query with `legacy` is refused. Every query must be held by a query node. A filter node's `spec` holds only `conditions` (a list of at most 12 objects) and `text`. A map's `layers` is a list of at most 12 objects, each with its own `source` node id. |
| `connections` | `[{ "id", "connection": <Datasource body, CONTRACT.md> }]`. `id` is the desktop connection id. At most 50. |
| `credentials` | `[{ "ref", "credential": <Credential body with every secret field> }]`. |
| `confirm` | `{ "connectionIds": [...], "credentialRefs": [...] }`: the ids the person confirmed. Each list must equal the ids sent. |
| `thumbnail` | Optional `{ "contentType": "image/png"\|"image/jpeg"\|"image/webp", "data": <base64> }`, at most 1 MiB. A schematic render without map tiles. |
| `access` | First publish only. Default `solo_yo`. On `/versions` it is refused. |
| `invites` | First publish only: `{"emails": [...], "teams": [...]}`, the same rules as `POST .../invites`. |
| `data` | Optional `{queryId: Reading}`: the rows the desktop last read (`columns`, `rows`, `at`, `rowCount`, `truncated`). At most 5 000 rows and 100 columns per query and 8 MiB in all. Ids that are not queries of the board are ignored. |

Rules, checked before anything is stored:

| Rule | Error |
| --- | --- |
| `confirm` lists differ from the ids sent, or a credential no connection names | `upload_list_mismatch` |
| A connection's `credentialRef` is not among the credentials sent | `credential_not_listed` |
| A connection no query uses | `connection_unused` |
| A reading with too many rows or columns, or `at` not ISO-8601 | `invalid_request`, `details.queryId` |
| Readings over 8 MiB | `body_too_large` |
| Body fails the board rules | `invalid_board` |
| An `asset:<name>` in a note was not uploaded by this owner | `asset_missing`, `details.assets` |
| First publish of a board id this owner already shared | `already_shared`, `details.shareId`: publish to `/versions` instead |
| `/versions` with another board id | `invalid_request` |

A connection the server cannot run does not fail the publish. It is not stored. Its queries run on a runner of the owner that declares the connection (see Runners). Without one, they show the rows in `data` and later data requests. The server cannot run:

| Connection | Reason |
| --- | --- |
| Not sent | The desktop keeps it, as for `SQLITE` and the ModularIoT session (`modulariot`). |
| A type other than `POSTGREST`, `POSTGRESQL`, `MYSQL`, `MARIADB`, `BIGQUERY` | The server has no driver for it or no file to read. |
| `settings.caCert` set | The certificate is a file on the desktop. |
| A host (database `host`, PostgREST `target`, OAuth2 `tokenUrl`) that does not resolve within 5 s, or resolves to a loopback, private, link-local, CGNAT, multicast or documentation address outside `TRAMA_ALLOW_NETWORKS` | The server does not reach it. |
| A body or credential the dashboard rules refuse | |
| An id this owner already published with another type | The stored connection keeps its type. |

`ShareDetail.runnerQueries` lists `{query, runner, runnerName}` for each query a runner runs now. `ShareDetail.desktopQueries` lists the query ids whose rows come from the desktop.

Then the server stores the credentials of the connections it runs, encrypted with its own key, stores those connections under their local ids in the owner scope (a later publish with the same id replaces them), saves the version, and replaces the share's readings with `data`. A new version replaces the current one for viewers at once; the newest `TRAMA_KEEP_VERSIONS` stay.

Secrets travel only in this request body. No endpoint returns them, and they are not logged.

### `PUT /api/shares/{id}/data`

Body `{"data": {queryId: Reading}}`, the same rules as `data` in a publish. The desktop sends it while the board is open and its queries refresh. Only queries in `desktopQueries` of the current version are stored; other ids are ignored. Viewers get the new rows at once, as `update` events. At most one request every 5 s per share, with bursts of 2: `429 rate_limited`. A data request does not create a version.

### `GET /api/shares`

| Query | Rule |
| --- | --- |
| `scope` | `mine`: shares this user published. `withMe`: others' shares that invite this user's verified email (with `platform`: in this organisation), or one of the user's teams, or that are `organizacion`/`enlace` in this user's tenant. |
| `boardId` | With `mine`: only the share of this local board id (zero or one item, no cursor). |
| `limit` | 1 to 100, default 20. |
| `cursor` | `nextCursor` of the previous page. |

Ordered by `updatedAt`, newest first. Items of `mine` carry `boardId`; items of `withMe` do not. Every item carries `organization`, the share's organisation slug or `null`.

### `PATCH /api/shares/{id}/access`, invites

`PATCH` body `{"access": "solo_yo"|"organizacion"|"enlace"}`.

`POST .../invites` body `{"emails": [...], "teams": [...], "role": "lector"}`: 1 to 50 emails and team ids together; at most 100 people and teams per share (`too_many_invites`). Emails are stored lower case. A team is stored with the name the directory gives for it. With `claims` and an empty `TRAMA_OIDC_TEAMS_CLAIM`, `teams` is refused. With `platform`, see Organisations.

A team invitation lets in a user who is in the team and whose tenant equals the owner's. The same id in another tenant does not match.

`DELETE .../invites/{email}` and `DELETE .../teams/{team}` answer `404` when that person or team is not invited. After a change, open event streams of viewers who lost access end with `revoked` reason `access`.

### `GET /api/directory`

Invite suggestions. `q` is matched against email, name and team id or name, case-insensitive; empty `q` returns the people and teams this user invited last. `limit` 1 to 20, default 8.

`DirectoryEntry` is `{"type": "person", "email", "name"}` or `{"type": "team", "id", "name", "members"}`; `members` is `null` when unknown.

`TRAMA_DIRECTORY` picks the implementation of the `Directory` trait (`src/directory.rs`):

| Value | Source |
| --- | --- |
| `local` | Default with `claims`. People of the caller's tenant who called `/api/me` or opened a share, with a verified email; teams from their tokens; people and teams the caller invited. With `--dev-auth` also the teams `operaciones` and `finanzas`. |
| `platform` | Default with `platform`, which it needs. Active members and teams of the caller's organisation, read from the platform with the caller's token; `members` is the team's member count. An empty `q` lists the people and teams the caller invited last that are still in the organisation. Platform failures answer `503 directory_unavailable`; the dialog still invites by email. |

### `DELETE /api/shares/{id}`

Ends open streams (`revoked`, reason `unpublished`), deletes the share, its versions, invitations and thumbnails, and then every connection and credential of the owner that no kept version of another share uses. Images that no version uses are deleted when older than one hour.

### `GET /api/view/{id}`

Returns `View`: the current document for viewers, the owner's name, the viewer's role, and `mapboxToken`: `TRAMA_MAPBOX_PUBLIC_TOKEN` when the board has a map view, else `null`. Without it the viewer draws maps without tiles. Each call is recorded as a `view`.

The document keeps nodes (filter nodes with their conditions), edges, frames and, per query, `kind`, `title`, `refresh` and `paused`. A map keeps `detail.lookup` only when the server or a runner runs both its rows and the lookup query. Every query has `connectionId: ""` and `parameters: []`; `statement`, `path` and parameter values are removed. Owners read the document as published with `GET /api/shares/{id}/board`. Query ids stay, and `update` events use them.

Images and the thumbnail need the same access. Fetch them with the `Authorization` header and show them through a blob URL. Assets answer only names the current version uses.

### Events

`GET /api/view/{id}/events` streams Server-Sent Events. `EventSource` cannot send headers: first call `POST /api/view/{id}/ticket` with the session, then open `events?ticket=<ticket>`. A ticket works once, for that share, within 60 s, and carries the identity of the caller.

| Event | Data |
| --- | --- |
| `ready` | `{"id", "version", "role", "queries": [queryId]}`. First event. |
| `update` | The desktop's `LiveUpdate` shape. `key` is the board's query id. A query in `desktopQueries` has `origin` `snapshot`, status `vivo`, and `reading` and `readingAt` from the last rows the desktop sent or a runner read; without rows it has no `reading`. A query the server or a runner runs gets the stored rows the same way until its first run. `error` keeps `at`, `kind`, `stage` and `status`; `message` is a fixed Spanish text by stage, and by side for other stages («La consulta falló en el servidor.» or «La consulta falló en la isla.»); `detail`, `position` and `engineCode` are removed, since the engine's text can name tables or hosts. `reading` comes when the rows changed or with the first state. Sent for each query right after `ready`. |
| `version` | `{"version"}`. A new version replaced the current one: fetch `/api/view/{id}` again. Fresh `update` events follow. |
| `revoked` | `{"reason": "unpublished"\|"access"\|"shutdown"}`. The stream ends. |
| `expired` | `{}` at the token's `exp`: reconnect with a new token. `{"reason": "unverified"}` after the offline grace with `platform`: reconnect when the platform answers. The stream ends. |

A comment line is sent every `TRAMA_SSE_HEARTBEAT_SECONDS` (default 20, below the usual 60 s proxy idle timeout). The response carries `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`, and is never compressed. Viewers cannot send SQL, connection ids or parameter values; queries run as the published version defines them. A viewer's changes to filter conditions narrow the rows already sent to that browser and never reach the server. The one exception is the map lookup below, which binds a key the map already shows.

One poller runs per share version, shared by all its viewers. It starts with the first viewer and stops `TRAMA_VIEWER_GRACE_SECONDS` after the last one leaves. Each connection runs at most its pool size at once, each query within its `timeoutSeconds`, and the server at most `TRAMA_MAX_RUNNING` runs. Readings of server queries stay in memory only. Readings of runner queries are also stored, as the desktop's rows are.

### `POST /api/view/{id}/lookup`

Body `{"node", "key"}`. Runs the lookup of map node `node` (`detail.lookup` in its spec) for the unit `key`, and returns the query's columns and its first row (`null` without rows). The server refuses the request unless all of these hold:

| Check | Error |
| --- | --- |
| At most `TRAMA_LOOKUPS_PER_MINUTE` lookups per viewer of the share; anonymous viewers of a link share share one budget | `429 rate_limited` |
| `node` is a map of the current version whose lookup query exists, declares the parameter and runs on the server or a runner; the map's own rows (its first input without a layer config) come from a query node directly or through filter nodes | `404 not_found` |
| A viewer holds the event stream, so the map's query has a reading | `409 not_live` |
| `key` is in the map's `key` column of that latest reading, and fits the parameter's type | `422 key_not_shown` |

The query runs as published with only that parameter bound to `key`, on the share's poller: same pools, `timeoutSeconds` and audit (`Compartir`). Answers are reused for 30 s per query and value. Each call is recorded as `lookup`. A failed run answers `502 lookup_failed` with the fixed texts of `update` errors.

### `POST /dev/token`

Body `{"sub", "email"?, "name"?, "tenant"?}`. Returns a token of the development issuer with `email_verified: true`.

## Runners

A runner is a Trama island (`trama-island agent`) on the owner's network. The desktop app creates the runner and sends its token to the island, sealed for it, through the platform. It runs the queries of the owner's shares on connections the server cannot run, with connections and credentials the server never receives. It opens one event stream, receives jobs on it, and posts each result back.

| Method and path | Body | Answer |
| --- | --- | --- |
| `POST /api/runners` | `{"name"}`, 1 to 80 characters after trimming. The caller's owner scope, placed in the organisation as for `POST /api/shares`. | `201 CreatedRunner` |
| `GET /api/runners` | | `200 {"items": RunnerSummary[]}`: the caller's owner scope, newest first |
| `DELETE /api/runners/{id}` | | `204`. `404` for a runner of another owner scope. Its stream ends with `revoked` `deleted`. |
| `POST /api/runner/stream` | `Hello`, at most 64 KiB | `200 text/event-stream` |
| `POST /api/runner/jobs/{job}` | `Outcome`, at most 8 MiB plus 64 KiB | `204`. `404` for a job that is not pending on this runner. |

| Shape | Fields |
| --- | --- |
| `RunnerSummary` | `{id, name, createdAt, lastSeenAt, online, connections: [{id, type}]}`. `lastSeenAt` is `null` before the first stream. `connections` are the ones its last stream declared. |
| `CreatedRunner` | `RunnerSummary` plus `token`. No other answer carries the token. |
| `Hello` | `{connections: [{id, type}], version}`. 1 to 50 distinct ids, each a board connection id of at most 128 characters, each `type` a connection type name. Otherwise `400 invalid_request`. |
| `Outcome` | `{"reading": Reading}` or `{"error": {kind, message, status?, stage?, code?, detail?, position?}}`. An unknown `kind` reads as `upstream`. |

| Token | Rule |
| --- | --- |
| Format | `<runner id>.<secret>`. The runner id has the share id format. The secret is 32 random bytes in base64url without padding. |
| Use | `Authorization: Bearer <token>` on the two runner endpoints. |
| Storage | `sharing.db` keeps the SHA-256 of the secret. The server compares it in constant time. |
| Refused | A wrong or malformed token, or the token of a deleted runner: `401 unauthenticated`. |

Stream events:

| Event | Data |
| --- | --- |
| `ready` | `{runner, name, connections: [id]}`. First event. |
| `run` | `{job, share, board, request, limits: {maxRows, maxBytes, timeoutMs}}`. `request` is the query as published, with its statement or path and its parameter values. `board` is the share's title. |
| `revoked` | `{"reason": "deleted"\|"replaced"\|"shutdown"}`. The stream ends. |

A comment line is sent every `TRAMA_SSE_HEARTBEAT_SECONDS`, with the response headers of viewer events. A runner has one stream: a new one ends the previous one with `revoked` `replaced`. Opening a stream saves the declared connections and sets `lastSeenAt`. Each posted result sets `lastSeenAt` again.

| Result | Job ends with | Answer |
| --- | --- | --- |
| `reading` within the reading limits of a publish | The reading | `204` |
| `error` | That error. Viewers see the fixed texts of `update` errors. | `204` |
| Not an `Outcome`, more than 5 000 rows or 100 columns, or `at` not ISO-8601 | `invalid` | `400 invalid_request` |
| A reading over 8 MiB | `limit` | `413 body_too_large` |
| No result within the query's `timeoutSeconds` plus 10 s | `upstream`, stage `timeout` | A later post: `404` |
| The stream ends first | `upstream` | A later post: `404` |

Each query of a share's current version runs on one side:

| Query's connection | Runs on |
| --- | --- |
| Uploaded with the version | The server |
| Declared by an open stream of a runner of the share's owner scope; the newest stream when several declare it | That runner, through the share's poller |
| Neither | The desktop: rows of `data` and `PUT /data` |

`ShareDetail`, `GET /api/view/{id}`, viewer events, `PUT /data` and map lookups use this split. When a runner stream of an owner scope opens or ends, or its owner deletes a runner, the poller of each share of that owner scope restarts with the new split. Viewers then receive an `update` for every query again, without a `version` event. A job for a connection no runner serves fails with `unsupported`.

Each reading of a runner query is stored in `share_readings`, in the format of the desktop's rows. Rows that did not change get only their new time. A viewer who opens the share while the runner is offline, or before its first run, gets the last rows with `origin` `snapshot` and their `readingAt`. A new version replaces the stored rows with its `data`.

| Runner limit | Value |
| --- | --- |
| Runners per owner scope | 10, then `409 runner_limit` |
| Connections per stream | 50 |
| Jobs in flight per runner | 32. More fail with `busy`; the poller tries again 5 s later. |
| Runs at once per runner connection | 2 |
| Refresh floor of a runner connection | The floor of its declared type, as for an uploaded connection of that type |

## Errors

| Code | Status |
| --- | --- |
| `invalid_request` (`details.email`, `details.team`), `invalid_board` (`details.field`), `invalid_asset`, `invalid_thumbnail`, `organization_required` | 400 |
| `unauthenticated`, `ticket_invalid` | 401 |
| `forbidden`, `not_member`, `email_unverified`, `plan_required`, `plan_limit` | 403 |
| `not_found` | 404 |
| `already_shared`, `not_live`, `runner_limit` | 409 |
| `body_too_large` | 413 |
| `upload_list_mismatch`, `connection_unused`, `credential_not_listed`, `asset_missing`, `too_many_invites`, `invitee_not_member`, `key_not_shown` | 422 |
| `rate_limited` | 429 |
| `internal` | 500 |
| `lookup_failed` | 502 |
| `directory_unavailable` | 503 |
| `newsletter_unavailable` | 503 |

Publish errors about one connection or credential carry `details.connectionId` or `details.credentialRef`.

## Limits

| Limit | Value |
| --- | --- |
| Request body | 64 KiB; publish 16 MiB; data 8 MiB plus 64 KiB; image 10 MiB |
| Readings | 5 000 rows and 100 columns per query; 8 MiB per publish or data request |
| Data requests per share | One every 5 s, bursts of 2 |
| Board document | 4 MiB, 200 queries, 5 000 nodes |
| Thumbnail | 1 MiB |
| Requests per client address | `TRAMA_RATE_PER_IP` per second, bursts of 3×. See Client address. |
| Writes per user | `TRAMA_WRITES_PER_MINUTE` (publish, images, access, invites, unpublish, runners) |
| Runners | See Runners |
| Map lookups per viewer and share | `TRAMA_LOOKUPS_PER_MINUTE` (default 30) |

### Client address

| Peer | Client address |
| --- | --- |
| Not in `TRAMA_TRUSTED_PROXIES`, or the list is empty | The peer. `X-Forwarded-For` is ignored. |
| In `TRAMA_TRUSTED_PROXIES` | Read `X-Forwarded-For` (every header, in order) from the right. Skip entries inside `TRAMA_TRUSTED_PROXIES`, and the first `TRAMA_TRUSTED_PROXY_HOPS - 1` entries whatever their address. The first entry left is the client. An unreadable entry: the peer. Only proxies: the left-most of them. |

With one ingress in front, set `TRAMA_TRUSTED_PROXIES` to the ingress pods' range and keep `TRAMA_TRUSTED_PROXY_HOPS=1`. With a load balancer in front of the ingress that appends its own address outside that range, set `2`. Entries a client sends are to the left of the ones the proxies append, so they are never read. Writes are limited per signed-in user (owner scope), not per address.

## Web viewer sign-in

The viewer runs Authorization Code with PKCE, `state` and `nonce`, scope `TRAMA_OIDC_VIEWER_SCOPE`, as the public client `TRAMA_OIDC_VIEWER_CLIENT_ID`, with no `audience` parameter. It checks the ID token's issuer, audience, expiry and `nonce`, keeps it in memory only, and sends it as the session. The server checks its signature.

| Moment | Viewer |
| --- | --- |
| A board answers `401`, or the session expires (`expired` event) | Redirects to the issuer with `prompt=none`. With a session at the issuer it comes back signed in. |
| The issuer answers `login_required` or similar, or a silent try ran less than a minute ago | Shows the app's sign-in screen: one button per `TRAMA_OIDC_VIEWER_CONNECTIONS` provider, plus the e-mail field with `TRAMA_OIDC_VIEWER_PASSWORDLESS`. A button redirects without `prompt`, with `connection` set, so the issuer goes straight to that provider. The e-mail field calls `/passwordless/start` and the passwordless OTP grant with `redirect_uri` `<base URL>/auth/callback`, as the app does; the client needs that grant. With neither setting it shows "Continuar", a redirect to the issuer's own page. |
| Page reload | The token is gone; the first `401` signs in again through the issuer's session. A sign-in with the e-mail code opens no issuer session, so after a reload the person asks for a new code. |
| "Cerrar sesión" | Forgets the token and redirects to the issuer's `end_session_endpoint` with `id_token_hint` and `post_logout_redirect_uri`. Without that endpoint it goes to `/auth/signed-out` directly. No silent sign-in until the person signs in again. |

Register at the identity provider (this server creates nothing there). `<base>` is `TRAMA_PUBLIC_BASE_URL`:

| Setting | Value |
| --- | --- |
| Client | The public (single-page, no secret, token endpoint auth `none`) client of the platform app, the one whose ID tokens the desktop app sends. Then `TRAMA_OIDC_VIEWER_CLIENT_ID` and `TRAMA_OIDC_AUDIENCE` are that one client id, and the platform accepts the viewer's token. A separate viewer client works only if the platform accepts its ID tokens; add its id to `TRAMA_OIDC_AUDIENCE`. |
| Grant | Authorization Code with PKCE. No refresh tokens. |
| Allowed callback URL | `<base>/auth/callback` |
| Allowed logout URL | `<base>/auth/signed-out` |
| Allowed web origin and allowed CORS origin | The viewer origin, `<base>` without a path. The token request is a cross-origin `fetch`. |
| Tenant | OIDC RP-initiated logout with `end_session_endpoint` in discovery turned on, so "Cerrar sesión" ends the issuer's session. |
| ID token lifetime | The viewer's session length. |

`TRAMA_OIDC_ISSUER` is the issuer exactly as discovery prints it (with Auth0, `https://<tenant domain>/` with the slash). The viewer page's `connect-src` adds the issuer origin; its discovery, token and logout endpoints must be on that origin.

## Desktop sign-in return

Release builds of the desktop app with `TRAMA_PUBLIC_SHARING_URL` send the identity provider back to `<base>/desktop/callback`. The page opens `com.microboxlabs.trama://callback` (the app's identifier) with `code`, `state`, `error` and `error_description` from its query, each at most 2048 characters. Other parameters are dropped. Without `state` and a `code` or an `error` it opens nothing. The app checks `state` and redeems the code with the same `redirect_uri`.

| Setting at the identity provider | Value |
| --- | --- |
| Allowed callback URL of the desktop client (`MIOT_OIDC_CLIENT_ID`) | `<base>/desktop/callback` |

The page reads and writes no state. Logs carry its path, never its query.

## Running connections

The server's dashboard store is restricted (CONTRACT.md, Restricted store): every run resolves the host again and refuses addresses outside the public ranges and `TRAMA_ALLOW_NETWORKS`. HTTP requests connect only to checked addresses. SQL drivers resolve the name again when they connect, so a name that changes between the check and the connection is not caught.

## Response headers

| Header | Value |
| --- | --- |
| `Content-Security-Policy` | API: `default-src 'none'; frame-ancestors 'none'; sandbox`. Images: `default-src 'none'; style-src 'unsafe-inline'; sandbox`. `/desktop/callback`: `default-src 'none'`, its own script and style by hash. Viewer pages: `TRAMA_VIEWER_CSP` when set; otherwise `'self'` for scripts, styles (plus inline), fonts and requests, `blob:` and `data:` images, no workers; the issuer origin in `connect-src` when the viewer signs in; Mapbox hosts and `blob:` workers only on `/<shareId>` pages whose board has a map view, when `TRAMA_MAPBOX_PUBLIC_TOKEN` is set. |
| `Cache-Control` | API `no-store`; event stream `no-cache, no-transform`; images `private, max-age=3600`; thumbnails `private, no-cache`. |
| CORS | Only origins in `TRAMA_CORS_ORIGINS`; methods GET, POST, PUT, PATCH, DELETE; headers `authorization`, `content-type`, `x-trama-organization`; no cookies. |
| Others | Event stream `X-Accel-Buffering: no`. `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`, HSTS when the public URL is https. |

## Audit

`share_audit` records `publish`, `republish`, `unpublish`, `access`, `invite`, `uninvite` and `view`, with the user's `sub` and tenant. Each query run is recorded on its connection's activity as `Compartir` with the board title.

## Storage

| Path in `TRAMA_DATA_DIR` | Content |
| --- | --- |
| `connections.db` | Dashboard store: uploaded connections and credentials (AES-256-GCM), keyed by owner scope. |
| `sharing.db` | `shares`, `share_versions`, `share_version_connections` (the connections the server runs), `share_version_assets`, `share_readings` (the last rows per share and query, from the desktop or a runner), `share_invites`, `share_team_invites`, `owner_assets`, `share_audit`, `directory_people`, `beta_requests`, `runners` (with the SHA-256 of each token's secret). |
| `files/assets/<scope hash>/<name>` | Images. |
| `files/thumbnails/<shareId>/<version>.<ext>` | Thumbnails. |

Mapbox connections uploaded by earlier versions stay out of every listing and are deleted at the owner's next publish or unpublish.

SQLite on one volume allows one server replica. The tables use only TEXT, INTEGER and ISO-8601 text, so they move to PostgreSQL unchanged except `AUTOINCREMENT`. Files go through the `Blobs` trait, which a bucket can implement.

## Downloads

Desktop installers and updater files, at `<TRAMA_PUBLIC_BASE_URL>/downloads/`. Off unless `TRAMA_DOWNLOADS_ENABLED=true`. The release API exists only when `TRAMA_RELEASE_TOKEN_FILE` is also set. These endpoints are not part of the sharing contract snapshot.

| Method and path | Auth | Success |
| --- | --- | --- |
| `GET\|HEAD /downloads/latest.json` | none | `200` the current version's `latest.json`. `Cache-Control: no-cache`, `ETag`, no `Last-Modified`. |
| `GET /downloads/Trama-latest.dmg` | none | `302` to the current version's DMG. `Cache-Control: no-cache`. |
| `GET /downloads/Trama-latest-setup.exe`, `Trama-latest.msi`, `Trama-latest.AppImage`, `Trama-latest.deb`, `Trama-latest.rpm` | none | `302` to the current version's file with that ending, or `404` when it has none. |
| `GET\|HEAD /downloads/{version}/{file}` | none | `200` or `206` a file of a published version. `Cache-Control: public, max-age=31536000, immutable`, `ETag` (its SHA-256), `Last-Modified`, `Accept-Ranges: bytes`. |
| `PUT /api/admin/downloads/{version}/{file}` | release | `201 {"name","size","sha256"}`. Raw bytes, streamed to disk. Uploading the same file again replaces it until the version is published. |
| `POST /api/admin/downloads/{version}/publish` | release | `200 {"version","publishedAt","files":[{"name","size","sha256"}],"removed":[version]}`. Body `{"files": {name: sha256}}`. |
| `POST /api/admin/downloads/{version}/promote` | release | `200 {"current","previous"}`. Makes a published version current again (rollback). |
| `GET /api/admin/downloads` | release | `200 {"current","versions":[…],"staged":[version]}` |

`release` is `Authorization: Bearer <token>`, the content of `TRAMA_RELEASE_TOKEN_FILE` (32+ characters), compared in constant time. It is separate from user sign-in. Restart the server to change it.

| Rule | Value |
| --- | --- |
| Version | `X.Y.Z` or `X.Y.Z-pre.release` |
| File names | Start with a letter or digit; `A-Za-z0-9._+-`; no `..`; at most 128 characters |
| File kinds | `latest.json`, `SHA256SUMS.txt`, `.md`; sent as `attachment`: `.dmg`, `.tar.gz`, `.zip`, `.exe`, `.msi`, `.AppImage`, `.deb`, `.rpm`; and the `.sig` of each except `.dmg` |
| Served | Only files listed in a published version's manifest. Staged files, dotfiles and other names answer `404`. |
| Paths | `/downloads`, `/downloads/` and everything below are always routed here, never to the web viewer. A share id (22 characters) cannot be `downloads`. |
| Size | `TRAMA_DOWNLOADS_MAX_FILE_MB` per file, `TRAMA_DOWNLOADS_MAX_VERSION_MB` per version: `413 body_too_large` |
| Rate | `TRAMA_DOWNLOADS_PER_MINUTE` per client address for `/downloads`; `TRAMA_RELEASE_REQUESTS_PER_MINUTE` for the release API, counted before the token check |
| CORS | None |

**Publish** runs under one lock, in this order:

1. Refuse a version that is already published (`409 version_published`).
2. The staged files must be exactly the names in `files`, and `files` must include `latest.json` (`422 release_incomplete`, `details.missing`, `details.extra`).
3. Each file's SHA-256 must match (`422 checksum_mismatch`, `details.file`).
4. `latest.json` must declare this version and have a `platforms` object, which is empty for a release without updater signatures. Each platform must have a signature and a `url` whose last segment is a file of this version (`422 release_incomplete`).
5. Write `manifest.json`, rename `staging/<version>` to `versions/<version>`, then replace `current.json` by rename. Before this step nothing public changes.
6. Delete published versions past the newest `TRAMA_DOWNLOADS_KEEP_VERSIONS`, never the current one, and staging folders older than a day.

A publish retried after a lost answer gets `409`. Check `GET /downloads/latest.json` for the version.

| Path in the downloads folder | Content |
| --- | --- |
| `versions/<version>/` | Published files and `manifest.json` (names, sizes, SHA-256, `publishedAt`) |
| `staging/<version>/` | Uploaded, not yet published |
| `incoming/` | Uploads in progress; emptied at start |
| `current.json` | `{"version","installer"}` of the current version |
| `audit.jsonl` | One JSON line per `upload`, `publish`, `promote` and refused token (`denied`), with the client address |

**Trust.** The server does not hold the updater key. Installed apps install an update only when the archive's minisign signature (`.sig`, in `latest.json`) verifies against the public key built into the app. A leaked release token can publish files and change `latest.json`, but installed apps refuse an unsigned or wrongly signed update. A first download is protected only by the installer's code signature: Apple's Developer ID and notarization on macOS, a code-signing certificate on Windows. An unsigned build has neither. Rotate a leaked token by replacing the file and restarting; check `audit.jsonl` and `GET /api/admin/downloads` for what it published.

## Beta requests

The public site's form for beta access. Routed only when `TRAMA_SITE_DIR` is set; otherwise `404 not_found`. Not part of the sharing contract snapshot.

| Method and path | Auth | Success |
| --- | --- | --- |
| `POST /api/beta-requests` | none | `202 {"status":"received"}`. Body `{"email","name","company"?,"use"?,"website"?}`. |

| Rule | Value |
| --- | --- |
| `email` | Trimmed and lowercased; at most 254 characters; one `@`; a local part and a domain with a dot; no spaces or control characters |
| `name` | 1 to 120 characters after trimming; no control characters |
| `company` | At most 160 characters; no control characters |
| `use` | At most 1000 characters; line breaks allowed |
| `website` | Honeypot: when not empty, the answer is `202` and nothing is stored or sent |
| Repeats | An email that already asked gets the same `202`; no new row, no new mail |
| Errors | `400 invalid_request` for an invalid field; `429 rate_limited` |
| Rate | 5 valid requests per hour per client address, besides `TRAMA_RATE_PER_IP` |

Requests are stored in `sharing.db`, table `beta_requests`, without the client address. When `TRAMA_RESEND_API_KEY` and `TRAMA_MAIL_FROM` are set, a new request sends two mails through `POST {TRAMA_RESEND_URL}/emails`:

| Mail | To | Recorded in |
| --- | --- | --- |
| `Solicitud de beta de Trama`, reply-to the requester | `TRAMA_BETA_NOTIFY_TO` (skipped when empty) | `notified_at` |
| `Recibimos tu solicitud de acceso a Trama` | The requester | `confirmed_at` |

A mail that Resend does not accept adds one to `attempts`. Every 5 minutes the server sends again the missing mails of rows with fewer than 5 attempts, including rows stored while mail was off.

## Blog

A static Hugo and Pagefind build, served at `/blog/` from `TRAMA_BLOG_DIR`. The build and its upload belong to `microboxlabs/trama-content`. In GKE the folder is a read-only GCS mount.

```
<TRAMA_BLOG_DIR>/
  current.txt          64 lowercase hex characters, optional final line break
  releases/<id>/       one Hugo output per release; <id> is the SHA-256 the release is named by
    index.html
    <slug>/index.html
    404.html           optional
    pagefind/...
```

**Publish:** upload `releases/<id>/` completely, then write `<id>` to `current.txt`. **Roll back:** write the previous `<id>`. The server reads `current.txt` again after `TRAMA_BLOG_REFRESH_SECONDS` (5): the first request after that period gets the cached release and starts the read, later requests get the new one.

| Request | Answer |
| --- | --- |
| `GET /blog` | `308` to `/blog/`, query kept |
| `GET /blog/` | `index.html` of the active release |
| `GET /blog/<path>/` | `<path>/index.html` |
| `GET /blog/<path>` | The file; `308` to `/blog/<path>/` (query kept) when it is a folder with `index.html` |
| `GET /newsletter`, `/newsletter/` | `307` to `/blog/newsletter/` when that page exists; else `404` |
| `HEAD` | As `GET`, without the body. Other methods: `405`. |
| Not found | `404` with the release's `404.html`, or a plain `404` without one. `Cache-Control: no-store`. |
| Mount timeout (3 s), or no release loaded because the mount failed | `503`, `Retry-After: 30` |

| Rule | Value |
| --- | --- |
| Paths | Every segment is ASCII letters, digits, `.`, `-` or `_`, and does not start with `.`. Others answer `404` without file access. Links that resolve outside the release answer `404`. Folders are never listed. |
| Releases | Only the release named in `current.txt` is reachable. `/blog/releases/...` and `/blog/<id>/...` answer `404`. |
| Last good release | A `current.txt` that cannot be read (except when it does not exist), an invalid id, a missing folder or a release without `index.html` keep the release served before. A missing `current.txt` turns the blog off. |
| Homepage | Links marked `data-blog hidden` lose `hidden` while a release is loaded. The homepage uses the cached state and never waits for the mount. |
| `/robots.txt` | The site's file. Lines containing `/blog/` are removed while no release is loaded or `TRAMA_BLOG_DIR` is unset. `Cache-Control: no-cache`, no validators. |
| Validators | `ETag` from the release id, size and modification time; no `Last-Modified`. A rollback changes the `ETag`. |
| `Cache-Control` | `no-cache` for `.html`, `.xml`, `.json`, `.txt` and `pagefind*` files; `public, max-age=300` for the rest |
| Types | `.html` `text/html; charset=utf-8`, `.xml` `application/xml; charset=utf-8`, `.wasm` `application/wasm`, Pagefind `.pf_fragment`, `.pf_index`, `.pf_meta`, `.pagefind` `application/octet-stream`; others by extension |

| Response | `Content-Security-Policy` |
| --- | --- |
| HTML pages | `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; media-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'` |
| `pagefind/pagefind-worker.js` | `default-src 'none'; connect-src 'self'; script-src 'self' 'wasm-unsafe-eval'` |
| Other files | `default-src 'none'; frame-ancestors 'none'; sandbox` |

Pages must load scripts, styles, fonts and images from the blog itself; inline scripts are blocked.

**Local test:**

```sh
id=$(printf 'local' | shasum -a 256 | cut -d' ' -f1)
mkdir -p /tmp/trama-blog/releases/$id && cp -R <hugo public folder>/. /tmp/trama-blog/releases/$id/
printf '%s\n' "$id" > /tmp/trama-blog/current.txt
TRAMA_BLOG_DIR=/tmp/trama-blog TRAMA_BLOG_REFRESH_SECONDS=1 TRAMA_STATIC_DIR=dist-viewer TRAMA_SITE_DIR=dist-site \
  TRAMA_SECRET_KEY="$(openssl rand -base64 32)" cargo run --manifest-path src-tauri/Cargo.toml -p trama-server -- --dev-auth --data-dir /tmp/trama-server
```

Then open `http://127.0.0.1:8787/blog/`.

## Newsletter

Voluntary subscription to the blog's newsletter, with confirmation by mail. The form is on `/blog/newsletter/`. The mail and the confirmation pages are in English. Routed when `TRAMA_SITE_DIR` or `TRAMA_BLOG_DIR` is set; otherwise `404 not_found`. Not part of the sharing contract snapshot.

| Method and path | Success |
| --- | --- |
| `POST /api/newsletter/subscribe` | `202 {"status":"received"}`. Body `{"email","website"?}`. |
| `GET /newsletter/confirm?token=` | `200` page with a button; changes nothing, so mail scanners that open links do not confirm |
| `POST /newsletter/confirm` | Form field `token`. Adds the address to the segment and answers `200`. |

| Variable | Purpose |
| --- | --- |
| `TRAMA_NEWSLETTER_SEGMENT_ID` | Resend segment of confirmed subscribers |
| `TRAMA_RESEND_API_KEY`, `TRAMA_MAIL_FROM` | As for beta requests |
| `TRAMA_RESEND_URL` | Base URL of the Resend API; point it at a fake server in tests |
| `TRAMA_PUBLIC_BASE_URL` | Base of the link in the mail |

Without the segment, the key or the sender, subscribe answers `503 newsletter_unavailable`. Beta requests and the blog work as before.

| Rule | Value |
| --- | --- |
| `email` | As for beta requests |
| `website` | Honeypot: when not empty, `202` and nothing is stored or sent |
| Same answer | `202` for new, pending, confirmed and unsubscribed addresses. The link is mailed in the background. |
| Link | 44 random letters and digits, valid 24 hours. `sharing.db` keeps only its SHA-256. A new link replaces the previous one. |
| Repeats | A pending address gets at most one link every 10 minutes and three in any 24-hour period. A confirmed address gets no link. The previous link stays active until Resend accepts the replacement. |
| Before mailing | `GET /contacts/{email}`. Email requires a missing contact or an explicit `unsubscribed: false` in the response. |
| Confirm | `GET /contacts/{email}`; not found: `POST /contacts` with `unsubscribed: false` and the segment; found and subscribed: `POST /contacts/{email}/segments/{segment}`; found and unsubscribed: nothing changes |
| Beta requests | Never subscribed |
| Errors (subscribe) | `400 invalid_request`, `413 body_too_large`, `429 rate_limited`, `503 newsletter_unavailable` |
| Confirm pages | `200` confirmed (also when used again); `404` unknown or replaced link; `409` unsubscribed contact, left unsubscribed; `410` expired; `503` temporary failure or a send or confirmation in progress. Retry the same link. |
| Rate | 5 subscribe requests per hour per client address, besides `TRAMA_RATE_PER_IP` |
| Retention | Requests never confirmed are deleted 7 days after the link expires. Confirmed rows keep the address, the confirmation time and the attribution. |
| Logs | Only the mail domain; never the address or the link |

Unsubscribing happens in Resend, through the link in each newsletter. To subscribe an address that unsubscribed, change the contact in Resend.

## Telemetry

Product events from the desktop app, sent while its usage statistics switch is on. Always routed. Not part of the sharing contract snapshot; `src/telemetry/events.snapshot.json` mirrors the event list.

| Method and path | Auth | Success |
| --- | --- | --- |
| `POST /api/telemetry` | optional session | `202 {"status":"received"}`. Body `{"installation","appVersion","platform","events":[{"name","at","props"?}]}`. |

| Rule | Value |
| --- | --- |
| `installation` | `^[A-Za-z0-9-]{8,64}$` |
| `appVersion` | `^[A-Za-z0-9.+-]{1,32}$` |
| `platform` | `macos`, `windows` or `linux` |
| `events` | At most 50; body at most 16 KiB |
| Event | Dropped without an error when its name, a property or a value is not in the list (`telemetry::EVENTS`), a property is missing, `at` is not RFC 3339, or `at` is more than 7 days old or more than 1 day ahead |
| Token | Valid: the row keeps the subject and the organisation (`X-Trama-Organization` in platform mode). Absent or invalid: anonymous. Never the email. |
| Errors | `400 invalid_request` for the batch fields or more than 50 events; `413 body_too_large`; `429 rate_limited` |
| Rate | 60 requests per hour per client address, besides `TRAMA_RATE_PER_IP` |

Events are stored in `sharing.db`, table `telemetry_events`, one row per event, without the client address.

## Site statistics

The server writes one log line per counted event of the public site, with target `trama_web` and message `web event`. Nothing is stored. Page views and beta requests need `TRAMA_SITE_DIR`, blog views need `TRAMA_BLOG_DIR`; downloads are counted whenever `/downloads` serves files. With `TRAMA_LOG_FORMAT=json` the fields are under `fields`, which Cloud Logging shows as `jsonPayload.fields.*`. A `RUST_LOG` filter must keep target `trama_web` at `info`.

| Event (`web_event`) | Written when | Other fields |
| --- | --- | --- |
| `page_view` | `200` or `304` for `GET /`, `/download.html`, `/telemetry.html` or an HTML page under `/blog/` | `origin`; `page`: `home`, `download`, `telemetry`, `blog`, `article` or `newsletter`; `article` on article pages |
| `download_start` | Full `200` for `GET /downloads/{version}/{file}` of an installer, without `Range` | `origin`, `platform`: `macos`, `windows` or `linux`; `package`: `dmg`, `exe`, `msi`, `appimage`, `deb` or `rpm`; `article` |
| `beta_request` | `POST /api/beta-requests` stores a new address | `origin`, `article` |
| `newsletter_request` | `POST /api/newsletter/subscribe` stores a new address | `origin`, `article` |
| `newsletter_confirm` | `POST /newsletter/confirm` adds the address to the segment | `origin` and `article` of the request, not of the confirming browser |

`article` appears only when known.

| Rule | Value |
| --- | --- |
| `origin` | `google` (`google.<tld>`, `google.com.<cc>`, `google.co.<cc>` and their subdomains, the Google Android app), `bing` (`bing.com` and subdomains), `referral` (another host) or `direct` |
| Origin source | The `Referer` host when it is not this server; else the `trama_origin` cookie; else `direct`. Legacy page redirects use `Referrer-Policy: strict-origin`. |
| Cookie | `trama_origin=<google\|bing\|referral>; Max-Age=1800; Path=/; HttpOnly; SameSite=Lax` (`Secure` with an `https` base URL), set on a page view with an outside `Referer`. That response gets `Cache-Control: private, no-cache`. |
| Article | `/blog/<slug>/` with `<slug>` of 1 to 80 lowercase ASCII letters, digits and hyphens, not starting with a hyphen, and not `archive`, `tags`, `categories`, `authors`, `series`, `page`, `search`, `pagefind` or `newsletter` |
| Article cookie | `trama_article=<slug>`, same attributes as `trama_origin`, set on each counted article view. Conversions log it only when the slug is a top-level folder of the active release (listed when the release is loaded, no file access per event). |
| Not counted | `HEAD`; user agents that do not start with `Mozilla/` or name a robot, preview, monitor or script (this includes the app's updater); prefetches (`Sec-Purpose`, `Purpose`, `X-Moz`); `DNT: 1` or `Sec-GPC: 1`, which also set no cookie; redirects, `206`, `304` downloads, errors, updater archives, signatures, `latest.json`, `SHA256SUMS.txt`; repeated and honeypot beta and newsletter requests |
| Request span | The line also carries the request span of the server log: `method` and `path`, without the query |
| Never written | Client address, user agent, `Referer` URL, query strings, cookies other than the origin and article, form fields, email addresses, newsletter tokens |

Count the events of a GCP project's logs: `scripts/web-stats.sh <project> [freshness, default 30d]`. It prints `count,event,origin,page,platform,article`.

## Platform changes required

The platform API covers membership, teams and members for a regular member. These changes remove calls or close gaps. None exists today.

| Change | Route and shape | Permission | Removes |
| --- | --- | --- | --- |
| Organisation name in the access answer | `GET /api/v1/orgs/{slug}/me/access` adds `organizationName` (`displayName`, else `name`) | Unchanged (member) | The `GET /api/v1/me/scopes` call for names. That call evaluates every organisation and records a sign-in. `GET /api/organizations` still needs it. |
| Member search | `GET /api/v1/orgs/{slug}/team/members?q=&limit=` matching email and name, case-insensitive, `limit` 1 to 20, only `ACTIVE` members; same `MemberView` shape | `members:read` | Reading the full member list for each suggestion. |
| One member by email | `GET /api/v1/orgs/{slug}/team/members/by-email/{email}` → `200 MemberView` or `404` | `members:read` | Reading the full member list to check an email invitee. |
| One team | `GET /api/v1/orgs/{slug}/team/teams/{teamId}` → `200 TeamView` or `404` | `members:read` | Reading every team to check a team invitation. |
| Sharing permission | A module `trama` in an `AccessCatalog` with permission `trama:share` (publish and invite) and a role `TRAMA_PUBLISHER`, read from `me/access` `permissions` | Bound by organisation admins | Today every member may publish. With it, Trama refuses publishing without `trama:share` (`403 forbidden`). |
| User-token authorization check | `POST /api/v1/orgs/{slug}/authorization/check` is `@M2MAuth` (HS256 service token) and cannot take the caller's token. A user-token variant `GET /api/v1/orgs/{slug}/me/permissions/{code}` → `{allowed}` | Caller's own | Needed only if `permissions` stops being returned by `me/access`. |
