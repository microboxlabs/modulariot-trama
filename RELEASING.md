# Releasing Trama

One tag `vX.Y.Z` releases the app and the sharing server from the same commit. The tag builds a draft GitHub Release with the installers of the three systems, the signed updater files, one `latest.json` and `SHA256SUMS.txt`, and the server image `ghcr.io/microboxlabs/trama-server:X.Y.Z`. You publish the draft by hand; publishing releases the app update and deploys the server.

## Systems

| System | Runner | Files |
|---|---|---|
| macOS universal (Apple silicon and Intel) | `macos-15` | `Trama_X.Y.Z_universal.dmg`, `Trama_X.Y.Z_universal.app.tar.gz` (updater) |
| Windows x64 | `windows-2022` | `Trama_X.Y.Z_x64-setup.exe` (NSIS), `Trama_X.Y.Z_x64_en-US.msi` |
| Linux x64 | `ubuntu-22.04` | `Trama_X.Y.Z_amd64.AppImage`, `Trama_X.Y.Z_amd64.deb`, `Trama_X.Y.Z_x86_64.rpm` |

On Windows and Linux the installers are also the updater files. With the updater key each file gets a `.sig` and a `latest.json` entry:

| `latest.json` key | File |
|---|---|
| `darwin-aarch64`, `darwin-x86_64`, `darwin-universal` | `.app.tar.gz` |
| `windows-x86_64`, `windows-x86_64-nsis` | `-setup.exe` |
| `windows-x86_64-msi` | `.msi` |
| `linux-x86_64`, `linux-x86_64-appimage` | `.AppImage` |
| `linux-x86_64-deb`, `linux-x86_64-rpm` | `.deb`, `.rpm` |

Linux builds on the oldest supported Ubuntu runner, so the AppImage runs on distributions with glibc 2.35 or later.

**Code signing per system**

| System | Needs | Without it |
|---|---|---|
| macOS | Apple Developer ID Application certificate and notarization | Gatekeeper blocks the app; the user must allow it in System Settings › Privacy & Security |
| Windows | A code-signing certificate (OV, EV or Azure Trusted Signing). Not set up | SmartScreen shows "Windows protected your PC"; the user clicks More info › Run anyway. Some company policies block unsigned installers |
| Linux | Nothing | The AppImage runs after `chmod +x`; the `.deb` and `.rpm` install with the package manager |

The updater key is separate from code signing. Every system needs it to update itself.

| File | Purpose |
|---|---|
| `.github/workflows/release-desktop.yml` | **Release (app and server)**: builds the app on a `vX.Y.Z` tag (draft release) or by manual run (artifacts only) |
| `.github/workflows/server-image.yml` | Builds the server image: `X.Y.Z` on the tag, `sha-<short>` and `latest` on `trunk` |
| `.github/workflows/release-desktop-publish.yml` | **Publish release**: when you publish the draft, copies the files to the public update location, then deploys the server image `X.Y.Z` |
| `scripts/version.mjs` | Sets and checks the app version |
| `scripts/release-notes.mjs` | Drafts, checks and prints the notes of a version |
| `scripts/updates.mjs` | Collects the build of one system into a download folder and writes `latest.json`; `merge` joins the three folders |
| `scripts/smoke-mcp.sh` | Checks that `trama mcp` answers `initialize` and `tools/list` on stdio |
| `scripts/publish-server.mjs` | Uploads and publishes the folder on a Trama sharing server, then checks it |
| `src/releases/vX.Y.Z.md` | Release notes, bundled in the app and used for the release and the updater |

## Prerequisites

**Apple**

1. Apple Developer Program membership for the MicroboxLabs team.
2. A Developer ID Application certificate. Export it with its private key as a `.p12` with a password, then encode it: `openssl base64 -A -in trama.p12 -out trama.p12.txt`.
3. Notarization credentials: an Apple ID with an app-specific password, or an App Store Connect API key (`.p8`).

**Updater key**

Generate the key pair once, on your Mac:

```sh
pnpm tauri signer generate -w ~/.tauri/trama-updater.key
```

The command asks for a password and prints the public key. Then:

- Store the private key file and its password in the team password manager. If you lose the key, installed apps cannot verify a new version and every user must reinstall.
- Put the content of `~/.tauri/trama-updater.key` and the password in the secrets below.
- Commit the public key as `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`, in place of `TRAMA_UPDATER_PUBLIC_KEY_PLACEHOLDER`. The release workflow fails while the placeholder is there.

**Repository secrets** (Settings → Secrets and variables → Actions)

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE` | Content of `trama.p12.txt` |
| `APPLE_CERTIFICATE_PASSWORD` | Password of the `.p12` |
| `APPLE_SIGNING_IDENTITY` | Optional. `Developer ID Application: <name> (<team id>)`; read from the certificate when empty |
| `APPLE_TEAM_ID` | Team id |
| `APPLE_ID`, `APPLE_PASSWORD` | Apple ID and its app-specific password |
| `APPLE_API_ISSUER`, `APPLE_API_KEY`, `APPLE_API_PRIVATE_KEY` | Instead of the Apple ID: issuer id, key id and the `.p8` content |
| `TAURI_SIGNING_PRIVATE_KEY` | Content of `~/.tauri/trama-updater.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Its password |
| `TRAMA_RELEASE_TOKEN` | Only for a `server:` update target: the release token of that sharing server (`TRAMA_RELEASE_TOKEN_FILE` there) |
| `TRAMA_UPDATES_TOKEN` | Only for a `github:` update target: a token with write access to that repository's contents |

Without the Apple and updater secrets the workflow still builds. The artifact name ends in `UNSIGNED-for-testing`, no release is created, and a tag run fails at the end. Windows and Linux need only the updater secrets. To release an unsigned build anyway, see [Unsigned release](#unsigned-release).

**Repository variables**

| Variable | Default | Purpose |
|---|---|---|
| `TRAMA_DOWNLOAD_BASE_URL` | `https://trama.modulariot.com/downloads/{version}` | Base of the archive URL in `latest.json`. `{version}` becomes the version |
| `TRAMA_UPDATE_ENDPOINT` | `https://trama.modulariot.com/downloads/latest.json` (in `tauri.conf.json`) | Where the app looks for `latest.json` |
| `TRAMA_UPDATES_TARGET` | empty | Where the publish workflow copies the files: `server:https://trama.modulariot.com` or `github:<owner>/<repo>`. Empty means nothing is published |
| `TRAMA_ALLOW_UNSIGNED_RELEASE` | empty | `true` lets a tag without signing secrets create the draft release. See [Unsigned release](#unsigned-release) |

**Build settings**

The workflow-level `env` of `release-desktop.yml` sets these values for every system. They are public. Vite puts them in the bundle, and the Rust build reads `MIOT_OIDC_ISSUER`, `MIOT_OIDC_CLIENT_ID` and `MIOT_API_URL` to allow those hosts. The workflow fails when `MIOT_OIDC_ISSUER` or `MIOT_OIDC_CLIENT_ID` is empty.

| Variable | Value |
|---|---|
| `MIOT_OIDC_ISSUER` | `https://auth0.microboxlabs.com/` |
| `MIOT_OIDC_CLIENT_ID` | `XtCojMH2hxqLzI7hyNXsRfYueDXJJqCn` |
| `MIOT_OIDC_CONNECTIONS` | `Google:google-oauth2,Microsoft:ModularIoT-Entra-ID,GitHub:github` |
| `MIOT_OIDC_PASSWORDLESS` | `true` |
| `MIOT_API_URL` | `https://api.modulariot.com` |
| `MIOT_BASE_URL` | `https://modulariot.com` |
| `TRAMA_PUBLIC_SHARING_URL` | `https://trama.modulariot.com` |

To change one, edit the workflow and this table in the same PR. The variables are described in the README, section "Desktop sign-in".

## Milestones and issues

Release notes come from the **issues** of a milestone, not from PRs. The owner's issue bot creates them: for each merged PR in a repository it observes, it opens an issue, puts it in the next patch milestone, links it to the PR (`## Reference` / `PR: <url>`) so the PR closes it, and adds the project. On the platform the milestones are `MIOT-X.Y.Z`.

- The owner adds `microboxlabs/modulariot-trama` to the bot's observed repositories. Nothing in this repository configures it.
- The notes script expects milestones named `TRAMA-X.Y.Z`. Set `TRAMA_MILESTONE_PREFIX` if the bot uses another prefix.
- For a minor or major version, rename or retitle the milestone before running the script.

The script sorts closed issues by label, then by the title prefix the bot copies from the PR:

| Section | Labels | Title prefix |
|---|---|---|
| Correcciones | `bug`, `regression`, `security` | `fix:`, `bug:` |
| Novedades | `enhancement`, `functionality`, `feature` | `feat:` |
| Mejoras | `UI/UX`, `performance`, `accessibility`, `localization`, `compatibility` | `perf:`, `refactor:`, `style:` |
| Otros cambios | none of the above | none of the above |
| Left out | `duplicate`, `invalid`, `wontfix` | `chore:`, `test:`, `ci:`, `build:`, `docs:` |

Open issues are left out. The script lists them, the left-out issues, and merged PRs that close no issue of the milestone. A PR without an issue usually means the bot does not observe the repository yet.

## Release step by step

1. Check the milestone `TRAMA-X.Y.Z`: every issue is closed, and nothing from the PR list above is missing.
2. Draft the notes:

   ```sh
   node scripts/release-notes.mjs draft --milestone TRAMA-X.Y.Z
   ```

   Add `--repo owner/name` once per repository to read more than this one.
3. Edit `src/releases/vX.Y.Z.md`. Rewrite each item in Spanish for analysts: what they can do now, no PR numbers, links only under Referencias. Replace `PENDIENTE` in the objective. An agent can do this with the `trama-release-notes` skill.
4. Bump the version:

   ```sh
   node scripts/version.mjs set X.Y.Z
   ```

5. Open a PR with the notes and the version, and merge it.
6. Tag the merge commit on `trunk` and push the tag:

   ```sh
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```

7. Wait for **Release (app and server)** and **Server Image** of the tag. The `macos` job checks the version against the tag and the notes, builds the universal app, signs, notarizes and staples it, and creates the draft release. The `desktop` jobs build Windows and Linux and smoke test them. The last job merges the three folders and uploads every file, `latest.json` and `SHA256SUMS.txt` to the draft.
8. Smoke test each system. Check every download with `shasum -a 256 -c SHA256SUMS.txt --ignore-missing` first.

   | System | Test |
   |---|---|
   | macOS, clean Mac or new user account | Open the DMG, drag Trama to Applications. Trama opens without a Gatekeeper warning. Sign in, open a board, connect an AI app, dictate a message. Novedades shows the notes of the new version |
   | Windows 10 or 11 | Run the `-setup.exe`. Sign in, open a board, connect an AI app |
   | Linux (Ubuntu 22.04 or later, GNOME or KDE) | Install the `.deb` or run the AppImage. Sign in, open a board, connect an AI app |

   The workflow already checks on Windows and Linux that the installed app stays up for 20 s and that `trama mcp` answers. The Linux job keeps a screenshot in the `smoke-linux` artifact.
9. Publish the draft release. If `TRAMA_UPDATES_TARGET` is set, **Publish release** copies the files to the update location and installed apps see the version on their next check. Then its `server` job deploys `trama-server:X.Y.Z` (see Server). Publishing the draft is the only step that reaches users. Publishing also closes the milestone `TRAMA-X.Y.Z`. It does not create the next milestone or move open issues; do that by hand.
10. Check the `publish` job's last line: `ok: …/downloads/latest.json is X.Y.Z`. Open `https://trama.modulariot.com/downloads/Trama-latest.dmg`; it downloads the new DMG.
11. Check the `server` job: it links the deploy run, which ends green. Open a shared board.

Tags up to 0.2.2 are named `desktop-vX.Y.Z`; the server was deployed by hand then.

## Server

The `server` job of **Publish release** waits up to 30 minutes for the image `X.Y.Z`, then runs **Deploy Trama** in `microboxlabs/miot-deployments` with `image_tag=X.Y.Z` and waits for it. That run deploys with Helm, checks the public URL, rolls back on failure, and writes the tag into its manifest. A failed deploy fails the job; the app update is already out.

| Setting | Value |
|---|---|
| Variable `TRAMA_SERVER_ENVIRONMENT` | Environment of `miot-deployments` to deploy, the name of its `config/trama/<environment>.json` |
| Secrets `DEPLOY_APP_ID`, `DEPLOY_APP_PRIVATE_KEY` | A GitHub App installed on `miot-deployments` with Actions: read and write |

Without them the job fails and says which is missing.

To deploy again or deploy another version, run **Deploy Trama** in `miot-deployments` with that `image_tag`.

## Unsigned release

With `TRAMA_ALLOW_UNSIGNED_RELEASE=true`, a tag without the Apple or updater secrets still creates the draft release.

| Part | Content |
|---|---|
| Files | The installers of the three systems and `SHA256SUMS.txt` |
| `latest.json` | Version, notes and date, with no `platforms`: installed apps find nothing to install |
| Release body | The notes, then a table per system saying whether the installer is signed and how to open it, and that the version does not update itself |
| Users | Install every later version by hand from the download page. An unsigned app cannot verify an update, so a later signed version does not reach it either |

Set the variable back to empty once the signing secrets exist.

A manual run of **Release (app and server)** builds the chosen branch without a release. Use it to test the build and the secrets. The `all-systems-X.Y.Z` artifact holds the merged folder.

## Update hosting

The repository is private, so its release files cannot be downloaded by the app. The app reads `latest.json` from `TRAMA_UPDATE_ENDPOINT`, and `latest.json` points at `TRAMA_DOWNLOAD_BASE_URL`. Both must be public HTTPS.

**Production: the sharing server.** Files are served from `https://trama.modulariot.com/downloads/` (trama-server, `TRAMA_DOWNLOADS_ENABLED=true`).

| Setting | Value |
|---|---|
| Variable `TRAMA_UPDATES_TARGET` | `server:https://trama.modulariot.com` |
| Variable `TRAMA_DOWNLOAD_BASE_URL`, `TRAMA_UPDATE_ENDPOINT` | Leave unset; the defaults point at this server |
| Secret `TRAMA_RELEASE_TOKEN` | The same value as the server's release token secret |

`scripts/publish-server.mjs` runs in this order:

1. `PUT /api/admin/downloads/<version>/<file>` for each file, `latest.json` last. Network errors, `429` and `5xx` are retried 5 times with backoff from 2 s.
2. `POST /api/admin/downloads/<version>/publish` with the SHA-256 of every file. The server checks names and checksums, then switches `latest.json` and the `Trama-latest.*` links in one rename. A failed check changes nothing public.
3. Reads `/downloads/latest.json` and the first KiB of each installer without the token.

A version that is already published answers `409`; the script then only runs step 3. To run it again, use **Publish release** with the tag (manual run). A manual run does not deploy the server.

| Public URL | Content |
|---|---|
| `/downloads/latest.json` | Current manifest, not cached |
| `/downloads/Trama-latest.dmg`, `Trama-latest-setup.exe`, `Trama-latest.msi`, `Trama-latest.AppImage`, `Trama-latest.deb`, `Trama-latest.rpm` | Redirect to the current version's file of that kind |
| `/downloads/<version>/<file>` | Files of a published version, cached for a year |

The server keeps the last 5 published versions (`TRAMA_DOWNLOADS_KEEP_VERSIONS`).

**Size limits.** A file may have at most 200 MB (`TRAMA_DOWNLOADS_MAX_FILE_MB`) and a version 600 MB (`TRAMA_DOWNLOADS_MAX_VERSION_MB`). The 0.1.0 AppImage has 94 MB; the unsigned files of the three systems about 182 MB, about 210 MB with the signed updater files. Five kept versions take about 1 GB of the server's disk.

The download page of the site reads `latest.json` and `SHA256SUMS.txt` of the current version and links to its installers.

**Self-hosted sharing servers.** Installed apps check the endpoint built into them. An app built with the default endpoint updates from `trama.modulariot.com` whatever sharing server it uses. For a build that updates from another server, set `TRAMA_UPDATE_ENDPOINT` and `TRAMA_DOWNLOAD_BASE_URL` to that server and `TRAMA_UPDATES_TARGET=server:<its URL>`.

**Public releases repository.** Still supported: `TRAMA_UPDATES_TARGET=github:microboxlabs/trama-releases`, `TRAMA_DOWNLOAD_BASE_URL=https://github.com/microboxlabs/trama-releases/releases/download/v{version}`, `TRAMA_UPDATE_ENDPOINT=https://github.com/microboxlabs/trama-releases/releases/latest/download/latest.json`, and the `TRAMA_UPDATES_TOKEN` secret. With this target, `latest.json` is not switched atomically: upload it last.

**Trust.** The server does not hold the updater key. Installed apps install only archives whose signature matches the public key in the app. A leaked `TRAMA_RELEASE_TOKEN` can publish files and change `latest.json`, but not install code on installed apps. A first DMG download is protected only by the Developer ID signature and notarization. If the token leaks, replace it on the server and in the secret, restart the server, and check its `audit.jsonl`.

The app checks for updates 5 seconds after start and from **Buscar actualizaciones…** (app menu and account menu). It shows the version and its notes, saves the boards, and waits while an AI session is running or an AI is working on the board. It downloads the archive, verifies its signature with the public key, replaces the app in place and relaunches.

The updater replaces `/Applications/Trama.app` at the same path, so the MCP command that AI apps run (`…/Trama.app/Contents/MacOS/trama mcp`) keeps working after an update. Installs from before the rename keep the path `/Applications/ModularIoT Trama.app` after an update. If such a user installs the DMG again, they get a second copy at `/Applications/Trama.app`; tell them to delete the old one and reconnect AI apps. If a user runs Trama from the DMG or from Downloads, macOS runs it from a random path; AI apps then show Trama as connected to another copy. Tell users to move Trama to Applications before connecting AI apps.

| System | Install path and MCP command after an update |
|---|---|
| Windows (NSIS, per user) | `%LOCALAPPDATA%\Trama\trama.exe mcp`; the updater runs the new installer in passive mode at the same path |
| Linux AppImage | The AppImage file itself (`$APPIMAGE`); the updater replaces the file in place |
| Linux `.deb`, `.rpm` | `/usr/bin/trama mcp`; the updater asks for the administrator password to install the package |

## Test an update locally

Use a separate macOS user account: the test app uses the same identifier and data folders as the real one.

1. Generate a throwaway key: `pnpm tauri signer generate -w /tmp/trama-test.key`. Do not commit it.
2. Write `/tmp/trama-test.conf.json`:

   ```json
   {
     "bundle": { "createUpdaterArtifacts": true, "macOS": { "signingIdentity": "-" } },
     "plugins": { "updater": {
       "pubkey": "<public key printed in step 1>",
       "endpoints": ["http://localhost:8765/latest.json"],
       "dangerousInsecureTransportProtocol": true
     } }
   }
   ```

3. Build the current version and install it in the test account:

   ```sh
   export TAURI_SIGNING_PRIVATE_KEY="$(cat /tmp/trama-test.key)" TAURI_SIGNING_PRIVATE_KEY_PASSWORD=<password>
   pnpm tauri build --config /tmp/trama-test.conf.json
   ```

4. Run `node scripts/version.mjs set <next patch>`, add `src/releases/v<next patch>.md` without `PENDIENTE`, and build again.
5. Collect and serve the second build:

   ```sh
   node scripts/updates.mjs --version <next patch> --bundle src-tauri/target/release/bundle --base-url https://localhost --out /tmp/trama-updates
   ```

   Edit the `url` values in `/tmp/trama-updates/latest.json` to `http://localhost:8765/<archive>`, then run `python3 -m http.server 8765 -d /tmp/trama-updates`.
6. Open the first build and choose **Buscar actualizaciones…**. After the relaunch, Novedades opens with the new notes.
7. Undo the version bump; do not commit the test configuration.

## Rollback

The updater does not install a lower version.

- **Stop a bad version from spreading:** make the previous version current again. Apps that already updated keep the bad version.

  ```sh
  curl -fsS -X POST -H "Authorization: Bearer $TRAMA_RELEASE_TOKEN" \
    https://trama.modulariot.com/api/admin/downloads/<previous version>/promote
  curl -fsS -H "Authorization: Bearer $TRAMA_RELEASE_TOKEN" https://trama.modulariot.com/api/admin/downloads
  ```

  The first call switches `latest.json` and `Trama-latest.dmg`. The second lists the published versions and the current one. Only the kept versions can be promoted. With a `github:` target, replace `latest.json` in the releases repository with the previous release's file.
- **Server:** run **Deploy Trama** in `miot-deployments` with the previous `image_tag`.
- **Fix it:** release the next patch with the revert. Apps on the bad version update to it.
- **One user:** download an earlier DMG from `https://trama.modulariot.com/downloads/<version>/Trama_<version>_universal.dmg` and install it over the app.

## Not covered

- Windows code signing.
- arm64 builds for Windows and Linux.
- Flatpak, Snap and package repositories (apt, dnf).
- The Mac App Store (needs App Sandbox entitlements and a different certificate).
- Release channels such as beta.
