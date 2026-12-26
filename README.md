<h1><img src="design/icon/trama-mark-d1.svg" alt="" width="72" height="72" align="middle"> Trama</h1>

[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=alert_status)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=security_rating)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=reliability_rating)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=sqale_rating)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Vulnerabilities](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=vulnerabilities)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![Bugs](https://sonarcloud.io/api/project_badges/measure?project=microboxlabs_modulariot-trama&metric=bugs)](https://sonarcloud.io/summary/overall?id=microboxlabs_modulariot-trama) [![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Trama is a desktop whiteboard for organizing notes and working with AI tools. Boards are stored in local project folders. AI tools can read and edit boards through Trama's MCP server.

## Development

Install Node.js, pnpm, Rust, and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
pnpm install --frozen-lockfile
pnpm tauri dev
```

Run `pnpm test` for TypeScript tests and `cargo test --manifest-path src-tauri/Cargo.toml --lib` for Rust tests.

## Desktop sign-in

Set these variables in the environment of `pnpm tauri dev` or `pnpm tauri build`. The Rust side reads `MIOT_OIDC_ISSUER`, `MIOT_OIDC_CLIENT_ID` and `MIOT_API_URL` at compile time to allow those hosts, so a value only in a `.env` file is not enough.

| Variable | Purpose |
| --- | --- |
| `MIOT_BASE_URL` | Platform web app. Sign-in through its CLI handoff page when the two OIDC variables are unset. |
| `MIOT_API_URL` | Platform API: organisations, plan and usage counts. |
| `MIOT_OIDC_ISSUER` | Identity provider issuer, exactly as its discovery document states it (Auth0: with the trailing slash). |
| `MIOT_OIDC_CLIENT_ID` | Native public client. Callbacks `http://127.0.0.1:{47631,47632,47633}/callback` (`pnpm tauri dev`), `<TRAMA_PUBLIC_SHARING_URL>/desktop/callback` (release), `com.microboxlabs.trama://callback` (release without `TRAMA_PUBLIC_SHARING_URL`). |
| `MIOT_OIDC_CONNECTIONS` | Federated buttons, `Label:connection` pairs separated by commas, for example `Google:google-oauth2`. |
| `MIOT_OIDC_PASSWORDLESS` | `true` shows the e-mail field: "Continuar" e-mails a six-digit code (connection `email`). Off by default. |

Without the last two, "Continuar" opens the provider's hosted page. Signing out is local: the provider's session stays, and the next browser sign-in asks for the account (`prompt=login`).

## Sharing server

`trama-server` serves shared boards to viewers. The API is in [SHARING.md](src-tauri/crates/trama-server/SHARING.md).

**Dev mode** runs on loopback with a built-in token issuer:

```sh
TRAMA_SECRET_KEY="$(openssl rand -base64 32)" cargo run --manifest-path src-tauri/Cargo.toml -p trama-server -- --dev-auth --data-dir /tmp/trama-server
curl -s -X POST localhost:8787/dev/token -H 'content-type: application/json' -d '{"sub":"dev-1","email":"dev@example.com","tenant":"org-dev"}'
```

The second command returns a token for `Authorization: Bearer`. A new key makes the stored credentials unreadable, so keep the same key for the same data folder.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TRAMA_BIND` | `127.0.0.1:8787` | Listen address. |
| `TRAMA_DATA_DIR` | required | Databases and files. |
| `TRAMA_SECRET_KEY_FILE`, `TRAMA_SECRET_KEY` | required | Key (32+ characters) that encrypts uploaded credentials. Prefer the file. |
| `TRAMA_PUBLIC_BASE_URL` | `http://127.0.0.1:8787` | Base of share links. |
| `TRAMA_OIDC_ISSUER` | required without `--dev-auth` | Accepted token issuer. |
| `TRAMA_OIDC_AUDIENCE` | required without `--dev-auth` | Accepted `aud` values, comma separated: the client ids whose ID tokens sign in. Must list `TRAMA_OIDC_VIEWER_CLIENT_ID`. |
| `TRAMA_OIDC_AUTHORIZED_PARTIES` | none | Accepted `azp` values, comma separated. Empty: `azp` is not checked. |
| `TRAMA_OIDC_JWKS_URL` | from discovery | Signing keys. |
| `TRAMA_OIDC_TENANT_CLAIM` | `org_id` | Claim with the tenant. |
| `TRAMA_OIDC_EMAIL_CLAIM`, `TRAMA_OIDC_EMAIL_VERIFIED_CLAIM` | `email`, `email_verified` | Email used for invitations, only when verified. Empty verified claim: trust the email. |
| `TRAMA_OIDC_NAME_CLAIM` | `name` | Display name. |
| `TRAMA_OIDC_TENANT_NAME_CLAIM` | `org_name` | Organization name shown in the share dialog. Empty: none. |
| `TRAMA_OIDC_TEAMS_CLAIM` | `teams` | Claim with the user's team ids, for team invitations. Empty: no teams. |
| `TRAMA_IDENTITY` | `claims` | Where organisations and teams come from: `claims` (the token claims above) or `platform` (the ModularIoT platform API). See SHARING.md, Organisations. |
| `TRAMA_DIRECTORY` | `local` with `claims`, `platform` with `platform` | Invite suggestions. See SHARING.md, `GET /api/directory`. |
| `TRAMA_PLATFORM_URL` | required with `platform` | Base URL of the platform API. https, http on loopback, or http to a host in `TRAMA_PLATFORM_ALLOW_HTTP_HOSTS`. |
| `TRAMA_PLATFORM_ALLOW_HTTP_HOSTS` | none | Cluster-internal hosts or `.svc` / `.svc.cluster.local` suffixes the platform URL may reach over plain http. Tokens cross that hop unencrypted. See SHARING.md, Organisations. |
| `TRAMA_PLATFORM_CACHE_SECONDS` | `300` | How long a membership, member list or team list is kept. A member who leaves loses access within this time. |
| `TRAMA_PLATFORM_CACHE_ENTRIES` | `10000` | Memberships kept at most. Member and team lists: one sixteenth, at least 16. |
| `TRAMA_PLATFORM_TIMEOUT_SECONDS` | `5` | Timeout of each platform request. |
| `TRAMA_PLATFORM_TEAM_URL` | none | Platform page where members are invited. The share dialog links to it when an invitee is not a member. |
| `TRAMA_PUBLIC_PLATFORM_URL` | none | The platform API as browsers reach it, for example `https://api.modulariot.com`. The islands console at `/islands` calls it with the viewer's sign-in; without it the console is off. |
| `TRAMA_MAPBOX_PUBLIC_TOKEN` | none | Public Mapbox token (`pk.`) for viewers of boards with maps. `sk.` tokens stop the server at start. Without it maps show no tiles. |
| `TRAMA_OIDC_LEEWAY_SECONDS` | `60` | Clock skew. |
| `TRAMA_DEV_AUTH` | `false` | Same as `--dev-auth`. Loopback only. |
| `TRAMA_CORS_ORIGINS` | none | Allowed browser origins, comma separated. |
| `TRAMA_ALLOW_NETWORKS` | none | CIDR ranges uploaded connections may reach although private. |
| `TRAMA_STATIC_DIR` | none | Web viewer bundle; `/<shareId>` serves its `index.html`. |
| `TRAMA_SITE_DIR` | none | Public site (`dist-site`, `/app/site` in the image). Its `index.html` answers `/` in place of the viewer's page; its other files answer by path after the viewer bundle's. Needs `TRAMA_STATIC_DIR`. |
| `TRAMA_OIDC_VIEWER_CLIENT_ID`, `TRAMA_OIDC_VIEWER_SCOPE` | none, `openid profile email` | Public client the web viewer signs in with (Authorization Code with PKCE; sends its ID token). See SHARING.md, Web viewer sign-in. |
| `TRAMA_OIDC_VIEWER_CONNECTIONS` | none | Sign-in providers of the web viewer, one button each: `Label:connection` pairs, comma separated (`Google:google-oauth2,GitHub:github`), the same format as the app's `MIOT_OIDC_CONNECTIONS`. Without it and `TRAMA_OIDC_VIEWER_PASSWORDLESS` the viewer opens the issuer's own sign-in page. |
| `TRAMA_OIDC_VIEWER_PASSWORDLESS` | `false` | `true` adds the app's e-mail field: the viewer asks the issuer's Authentication API to e-mail a code (connection `email`) and signs in with it. The viewer's client needs the Passwordless OTP grant and `<base URL>/auth/callback` among its callbacks. |
| `TRAMA_VIEWER_CSP` | computed per page | Replaces the viewer pages' Content-Security-Policy. |
| `TRAMA_KEEP_VERSIONS` | `5` | Versions kept per share. |
| `TRAMA_VIEWER_GRACE_SECONDS` | `30` | Queries keep running this long after the last viewer leaves. |
| `TRAMA_MAX_RUNNING` | `32` | Query runs at once. |
| `TRAMA_TRUSTED_PROXIES` | none | Proxy CIDR ranges whose `X-Forwarded-For` is read for the client address. Empty: the header is ignored. |
| `TRAMA_TRUSTED_PROXY_HOPS` | `1` | Proxies in front of the server, counting the one that connects. See SHARING.md, Client address. |
| `TRAMA_TRUST_PROXY` | removed | Any value other than `false` stops the server. Use `TRAMA_TRUSTED_PROXIES`. |
| `TRAMA_SSE_HEARTBEAT_SECONDS` | `20` | Comment line interval on event streams. Keep it below the proxies' idle timeout. |
| `TRAMA_RATE_PER_IP`, `TRAMA_WRITES_PER_MINUTE` | `20`, `60` | Rate limits. |
| `TRAMA_DOWNLOADS_ENABLED` | `false` | Serve desktop installers and updates at `/downloads/`. See SHARING.md, Downloads. |
| `TRAMA_DOWNLOADS_DIR` | `<TRAMA_DATA_DIR>/downloads` | Folder of the downloads. |
| `TRAMA_RELEASE_TOKEN_FILE` | none | Bearer token (32+ characters) for the release API. Without it uploads are off. Needs `TRAMA_DOWNLOADS_ENABLED`. |
| `TRAMA_DOWNLOADS_MAX_FILE_MB`, `TRAMA_DOWNLOADS_MAX_VERSION_MB` | `200`, `600` | Upload size caps. |
| `TRAMA_DOWNLOADS_KEEP_VERSIONS` | `5` | Published versions kept. Size the volume for this many versions. |
| `TRAMA_DOWNLOADS_PER_MINUTE`, `TRAMA_RELEASE_REQUESTS_PER_MINUTE` | `60`, `20` | Rate limits per client address for downloads and for the release API. |
| `TRAMA_RESEND_API_KEY` | none | Resend API key for beta request and newsletter mail. Mail is off unless this and `TRAMA_MAIL_FROM` are set; beta requests are stored either way. See SHARING.md, Beta requests. |
| `TRAMA_MAIL_FROM` | none | Sender of beta request and newsletter mail, such as `Trama <no-reply@example.com>`. |
| `TRAMA_BETA_NOTIFY_TO` | none | Team addresses, comma separated, that receive each new beta request. |
| `TRAMA_RESEND_URL` | `https://api.resend.com` | Base URL of the Resend API. |
| `TRAMA_NEWSLETTER_SEGMENT_ID` | none | Resend segment of confirmed newsletter subscribers. Subscriptions are off without it and mail. See SHARING.md, Newsletter. |
| `TRAMA_BLOG_DIR` | none | Blog folder: `current.txt` and `releases/`. Without it `/blog/` answers 404. See SHARING.md, Blog. |
| `TRAMA_BLOG_REFRESH_SECONDS` | `5` | How long the active blog release is kept before `current.txt` is read again. |
| `TRAMA_LOG_FORMAT` | `text` | `json` for structured logs. `RUST_LOG` sets the level. |

Tests: `cargo test --manifest-path src-tauri/Cargo.toml -p trama-server`. Set `TRAMA_TEST_LIVE_PG=1` with `initdb`, `pg_ctl` and `psql` on `PATH` to run the tests that read rows from a temporary PostgreSQL.

**Sharing from the app, locally.** Build the web viewer, run the server with it, and point the app at the server:

```sh
pnpm exec vite build --config vite.viewer.config.ts
TRAMA_SECRET_KEY_FILE=/tmp/trama-key TRAMA_ALLOW_NETWORKS=127.0.0.0/8,::1/128 \
  TRAMA_STATIC_DIR=dist-viewer cargo run --manifest-path src-tauri/Cargo.toml -p trama-server -- --dev-auth --data-dir /tmp/trama-server
TRAMA_PUBLIC_SHARING_URL=http://127.0.0.1:8787 pnpm tauri dev
```

| Piece | What it does |
| --- | --- |
| `TRAMA_PUBLIC_SHARING_URL` | Sharing server of the app build. Without it the Compartir dialog says none is configured. |
| `--dev-auth` with a development build | The dialog offers "Entrar en desarrollo", a token from the server's `/dev/token`. |
| `TRAMA_ALLOW_NETWORKS` | Lets a connection to a database on this computer be published. |
| `pnpm dev:viewer` | The viewer on port 1430, forwarding `/api` to the server on 8787. |
| `pnpm dev` (browser build) | Publishes through a dev-only path over the simulated connections; the app publishes from Rust. |

**Mapbox token.** Viewers' browsers receive `TRAMA_MAPBOX_PUBLIC_TOKEN`. In the Mapbox account:

- Restrict the token's URLs to the viewer origin (`TRAMA_PUBLIC_BASE_URL`).
- Give it only the public styles and tiles scopes.
- Set usage alerts or a quota on the account, and rotate the token by changing the variable and restarting.

Not ready for production:

- One replica only: SQLite and files on one volume, pollers and tickets in memory.
- SQL connections are checked against private addresses before each run, but the driver resolves the name again.
- No key rotation for the credentials key.
- No TLS in the server; run it behind a proxy that terminates TLS.
- Downloads are served by this one replica: a deploy or restart cuts downloads in progress. The updater and browsers can resume with range requests.

**Downloads trust.** Installed apps check the updater signature with the public key built into the app, so a leaked release token cannot install code on them. First-time DMG downloads rely on Apple notarization. See SHARING.md, Downloads.

See [RELEASING.md](RELEASING.md) to build and publish a macOS release.

## Public site

`site/` is Trama's public page: a static build, apart from the app and the viewer.

| Command | Result |
| --- | --- |
| `pnpm dev:site` | The page on port 1440. `/api` and `/downloads` go to a `trama-server` on port 8787; without one the beta form and the downloads page show their error and empty states. |
| `pnpm build:site` | HTML pages, `robots.txt` and `sitemap.xml` in `dist-site/`. Assets go in `dist-site/site/`. |

| File | Content |
| --- | --- |
| `site/index.html` | Homepage content and search metadata. |
| `site/seo.ts` | Structured data for Trama, ModularIoT and the monthly plans. |
| `site/public/robots.txt`, `site/public/sitemap.xml` | Allow crawling of each public page and list its canonical URL in the sitemap. The server removes the `/blog/` lines of `robots.txt` while the blog has no release. |
| `site/offers.json` | The plans shown: the response of the platform's `GET /api/v1/products/trama/offers`. Save it again when the catalog changes. |
| `site/figures/` | Drawings written into the page at build time. |
| `site/public/site/media/` | Recordings of the app. |

`trama-server` serves the build with `TRAMA_SITE_DIR`. The page offers the installer once the server has a published version (`/downloads/latest.json`); until then it links to the contact form. The blog at `/blog/` is built in `microboxlabs/trama-content` and served from `TRAMA_BLOG_DIR`; the homepage links it while a release is loaded. See SHARING.md, Blog.

## License

Copyright 2026 MicroboxLabs. Trama is licensed under the [Apache License 2.0](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for app logos and their terms.
