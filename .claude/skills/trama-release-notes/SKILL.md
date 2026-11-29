---
name: trama-release-notes
description: Write the release notes of a Trama desktop version from the issues of its GitHub milestone (Trama-X.Y.Z) into src/releases/vX.Y.Z.md, in Spanish for analysts. Use when asked to write, draft or review Trama release notes, "notas de versión" or "novedades" for a milestone or version.
---

# Trama release notes

Adapted from the platform's `gh-release-writer`. The notes come from the closed **issues** of the milestone. The owner's bot creates one issue per merged PR; its title is the PR title and its body starts with the PR summary, then `## Reference` / `PR: <url>`.

## Steps

1. Draft the file (read-only `gh` calls):

   ```sh
   node scripts/release-notes.mjs draft --milestone Trama-X.Y.Z [--repo owner/name]...
   ```

   Pass `--force` to replace an existing draft. The output lists open issues, left-out issues and merged PRs without an issue. Report those lists to the user; do not create issues.
2. Read each issue (`gh issue view <n> -R <repo>`) and its PR when the summary is not clear.
3. Rewrite `src/releases/vX.Y.Z.md`:
   - Keep the title line, `### Fecha:`, the section order (Novedades, Mejoras, Correcciones, Otros cambios) and `## Referencias`.
   - One item per change: `- **Name of the change**: what the analyst can do now or what works differently.` Join issues that form one change.
   - Spanish, plain and literal. No PR or issue numbers, no file names, no internal terms (MCP tool names, crate names, "webview"). Name UI elements as the app shows them.
   - Links only under `## Referencias`, one per issue.
   - Replace the `PENDIENTE` objective with one or two sentences.
   - Do not claim anything the issues do not say.
4. Check it: `node scripts/release-notes.mjs check X.Y.Z` must print nothing.
