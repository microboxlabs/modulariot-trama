# Releasing Trama for macOS

A release is a signed, notarized universal DMG, an updater archive, `latest.json` and checksums, attached to a draft GitHub Release. You publish the draft by hand.

| File | Purpose |
|---|---|
| `.github/workflows/release-desktop.yml` | Builds on a `desktop-vX.Y.Z` tag (draft release) or by manual run (artifacts only) |
| `.github/workflows/release-desktop-publish.yml` | Copies the files to the public update location when you publish the draft |
| `scripts/version.mjs` | Sets and checks the app version |
| `scripts/release-notes.mjs` | Drafts, checks and prints the notes of a version |
| `scripts/updates.mjs` | Collects the build into the download folder and writes `latest.json` |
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

- Store the private key file and its password in the team password manager. If you lose the key, installed apps cannot verify a new version and every user must reinstall from a DMG.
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
| `TRAMA_UPDATES_TOKEN` | Only for a `github:` update target: a token with write access to that repository's contents |

Without the Apple and updater secrets the workflow still builds. The artifact name ends in `UNSIGNED-for-testing`, no release is created, and a tag run fails at the end.

**Repository variables**

| Variable | Default | Purpose |
|---|---|---|
| `TRAMA_DOWNLOAD_BASE_URL` | `https://trama.modulariot.com/downloads` | Base of the archive URL in `latest.json`. `{version}` becomes the version |
| `TRAMA_UPDATE_ENDPOINT` | `https://trama.modulariot.com/downloads/latest.json` (in `tauri.conf.json`) | Where the app looks for `latest.json` |
| `TRAMA_UPDATES_TARGET` | empty | Where the publish workflow copies the files. Empty means nothing is published |

## Milestones and issues

Release notes come from the **issues** of a milestone, not from PRs. The owner's issue bot creates them: for each merged PR in a repository it observes, it opens an issue, puts it in the next patch milestone, links it to the PR (`## Reference` / `PR: <url>`) so the PR closes it, and adds the project. On the platform the milestones are `MIOT-X.Y.Z`.

- The owner adds `microboxlabs/modulariot-trama` to the bot's observed repositories. Nothing in this repository configures it.
- The notes script expects milestones named `Trama-X.Y.Z`. Set `TRAMA_MILESTONE_PREFIX` if the bot uses another prefix.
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

1. Check the milestone `Trama-X.Y.Z`: every issue is closed, and nothing from the PR list above is missing.
2. Draft the notes:

   ```sh
   node scripts/release-notes.mjs draft --milestone Trama-X.Y.Z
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
   git tag desktop-vX.Y.Z && git push origin desktop-vX.Y.Z
   ```

7. Wait for **Release desktop (macOS)**. It checks the version against the tag and the notes, builds the universal app, signs, notarizes and staples it, and creates the draft release with the DMG, the updater archive, its signature, `latest.json` and `SHA256SUMS.txt`.
8. Smoke test on a clean Mac (or a new macOS user account):
   - Download the DMG from the draft, check `shasum -a 256` against `SHA256SUMS.txt`, open it, drag Trama to Applications.
   - Trama opens without a Gatekeeper warning.
   - Sign in, open a board, connect an AI app, dictate a message.
   - In Novedades, the notes of the new version show.
9. Publish the draft release. If `TRAMA_UPDATES_TARGET` is set, **Publish desktop update** copies the files to the update location and installed apps see the version on their next check.

A manual run of **Release desktop (macOS)** builds the current `trunk` without a release. Use it to test the build and the secrets.

## Update hosting

The repository is private, so its release files cannot be downloaded by the app. The app reads `latest.json` from `TRAMA_UPDATE_ENDPOINT`, and `latest.json` points at `TRAMA_DOWNLOAD_BASE_URL`. Both must be public HTTPS.

| Option | Setup |
|---|---|
| Public releases-only repository | Create a public repository, for example `microboxlabs/trama-releases`. Set `TRAMA_UPDATES_TARGET=github:microboxlabs/trama-releases`, `TRAMA_DOWNLOAD_BASE_URL=https://github.com/microboxlabs/trama-releases/releases/download/desktop-v{version}`, `TRAMA_UPDATE_ENDPOINT=https://github.com/microboxlabs/trama-releases/releases/latest/download/latest.json`, and the `TRAMA_UPDATES_TOKEN` secret. This is the only target the workflow implements. |
| Static folder of the sharing server | Serve a volume at `https://trama.modulariot.com/downloads/` and copy the files there. Add a step for that target to `release-desktop-publish.yml`. |
| Public bucket | Serve a bucket at the same path and upload the files. Add a step for that target to `release-desktop-publish.yml`. |

Whatever the target, upload `latest.json` last, so the app never reads a manifest whose archive is missing.

The app checks for updates 5 seconds after start and from **Buscar actualizaciones…** (app menu and account menu). It shows the version and its notes, saves the boards, and waits while an AI session is running or an AI is working on the board. It downloads the archive, verifies its signature with the public key, replaces the app in place and relaunches.

The updater replaces `/Applications/ModularIoT Trama.app` at the same path, so the MCP command that AI apps run (`…/ModularIoT Trama.app/Contents/MacOS/trama mcp`) keeps working after an update. If a user runs Trama from the DMG or from Downloads, macOS runs it from a random path; AI apps then show Trama as connected to another copy. Tell users to move Trama to Applications before connecting AI apps.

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

- **Stop a bad version from spreading:** replace `latest.json` at the update location with the previous release's file. Apps that already updated keep the bad version.
- **Fix it:** release the next patch with the revert. Apps on the bad version update to it.
- **One user:** download an earlier DMG from the releases and install it over the app.

## Not covered

- Windows and Linux builds.
- The Mac App Store (needs App Sandbox entitlements and a different certificate).
- Release channels such as beta.
