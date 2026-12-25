# Third-party notices

## Mapbox GL JS

- Package `mapbox-gl` 3.36.0, loaded only when a map node shows Mapbox tiles.
- Licence: Mapbox Web SDK licence (`node_modules/mapbox-gl/LICENSE.txt`), not open source. Use is allowed only with an active Mapbox account, under the Mapbox Terms of Service and Product Terms. Code related to billing, accounting or data collection may not be changed. The SDK sends limited de-identified usage data to Mapbox.
- Maps keep the Mapbox wordmark and the attribution (© Mapbox © OpenStreetMap, Improve this map) visible. Thumbnails and snapshots draw the schematic map, never tiles.

## theSVG (app logos)

- Source: https://github.com/GLINCKER/thesvg, commit `fb8fecae6cc048ebd25a595c94e54d14316b4871` (retrieved 2026-11-28).
- Files: every non-wordmark variant in `public/icons/<slug>/` for claude, claude-code, codex, cursor, gemini, github-copilot, google-antigravity and grok. Originals in `design/logos/thesvg/`; cleaned copies in `src/ai/logos/`. The variant used per app is the table in `src/ai/logos/index.ts`.
- Per-icon licence in the source manifest: claude and cursor CC0-1.0; claude-code, gemini, github-copilot, google-antigravity and grok MIT; codex "brand-use" (the site's trademark terms).
- Connection and credential marks, same commit: every non-wordmark variant of postgresql, mysql, mariadb, sqlite, mongodb, redis, microsoft-sql-server, google-bigquery, oauth, google-cloud, mapbox, sap, salesforce and odoo. Originals in `design/logos/thesvg/`; cleaned copies in `src/connections/logos/`; the variant per service is the table in `src/connections/logos/index.ts`. Licences in the source manifest: microsoft-sql-server, oauth and salesforce MIT; the others CC0-1.0.
- The PostgREST mark (`postgrest-light.svg`, `postgrest-dark.svg`) comes from ModularIoT's app (`turbo-repo/apps/app/public/credential-logos/`); originals in `design/logos/modulariot/`. The ModularIoT mark (`modulariot-light.svg`, `modulariot-dark.svg`) is ModularIoT's `public/logo2.svg`, with its ink colour fixed per theme.
- The marks are trademarks of their respective owners and are used only to identify the apps and services Trama connects to. Trama is not affiliated with or endorsed by them.

```
MIT License

Copyright (c) 2025 thesvg.org

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
