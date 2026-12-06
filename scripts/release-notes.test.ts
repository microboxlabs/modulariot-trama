import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without types
import { body, checkNotes, classify, cleanTitle, plan, prsWithoutIssue, render, summary, versionOf } from "./release-notes.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/milestone.json", import.meta.url), "utf8"));

describe("release notes from a milestone", () => {
  it("strips scope tags and conventional prefixes from bot titles", () => {
    expect(cleanTitle("feat(board): export a board as PNG")).toBe("Export a board as PNG");
    expect(cleanTitle("[app][core] Fix the query editor")).toBe("Fix the query editor");
    expect(cleanTitle("Neutral wording")).toBe("Neutral wording");
  });

  it("sorts issues by label first, then by title prefix", () => {
    const by = (title: string, labels: string[] = []) => classify({ title, labels });
    expect(by("anything", ["enhancement"])).toBe("novedades");
    expect(by("feat: x", ["bug"])).toBe("correcciones");
    expect(by("x", ["UI/UX"])).toBe("mejoras");
    expect(by("perf: x")).toBe("mejoras");
    expect(by("fix(app): x")).toBe("correcciones");
    expect(by("chore(release): prepare")).toBeNull();
    expect(by("test(live): x")).toBeNull();
    expect(by("feat: x", ["duplicate"])).toBeNull();
    expect(by("Plain title")).toBe("otros");
  });

  it("takes the summary before the bot's Reference section, without PR numbers or links", () => {
    expect(summary(fixture.issues[0].body)).toBe("Las pizarras se pueden exportar como imagen PNG desde el menú de la pizarra.");
    expect(summary("")).toBe("");
    expect(summary(`${"Una frase. ".repeat(60)}`, 50).length).toBeLessThanOrEqual(51);
  });

  it("reads the version from the milestone title", () => {
    expect(versionOf("TRAMA-0.2.0")).toBe("0.2.0");
    expect(versionOf("Trama 1.10.3")).toBe("1.10.3");
    expect(() => versionOf("Next")).toThrow();
  });

  it("leaves open and internal issues out and lists PRs without an issue", () => {
    const { sections, open, internal } = plan(fixture.issues);
    expect(sections.novedades.map((i: { number: number }) => i.number)).toEqual([21]);
    expect(sections.correcciones.map((i: { number: number }) => i.number)).toEqual([23]);
    expect(sections.mejoras.map((i: { number: number }) => i.number)).toEqual([25]);
    expect(sections.otros.map((i: { number: number }) => i.number)).toEqual([29]);
    expect(open.map((i: { number: number }) => i.number)).toEqual([31]);
    expect(internal.map((i: { number: number }) => i.number)).toEqual([27, 33]);
    expect(prsWithoutIssue(fixture.prs, fixture.issues).map((p: { number: number }) => p.number)).toEqual([30]);
  });

  it("renders the sections in order with links only in the footer", () => {
    const text = render({ version: "0.2.0", date: "01/12/2026", milestone: "TRAMA-0.2.0", issues: fixture.issues });
    expect(text.startsWith("# Release Notes v0.2.0 — Trama\n\n### Fecha: 01/12/2026\n")).toBe(true);
    const headings = text.split("\n").filter((l: string) => l.startsWith("## "));
    expect(headings).toEqual(["## Novedades", "## Mejoras", "## Correcciones", "## Otros cambios", "## Referencias"]);
    const [content, footer] = text.split("## Referencias");
    expect(content).not.toMatch(/https?:|#\d/);
    expect(footer).toContain("- [Export a board as PNG](https://github.com/microboxlabs/modulariot-trama/issues/21)");
    expect(text).not.toContain("Share a board by link");
    expect(text).toContain("PENDIENTE");
  });

  it("refuses notes that are missing or still a draft, and gives the body without the title", () => {
    const root = mkdtempSync(join(tmpdir(), "trama-notes-"));
    mkdirSync(join(root, "src/releases"), { recursive: true });
    expect(checkNotes(root, "0.2.0")[0]).toMatch(/Missing src\/releases\/v0.2.0.md; run: .* --milestone TRAMA-0.2.0$/);
    const draft = render({ version: "0.2.0", date: "01/12/2026", milestone: "TRAMA-0.2.0", issues: fixture.issues });
    writeFileSync(join(root, "src/releases/v0.2.0.md"), draft);
    expect(checkNotes(root, "0.2.0")).toEqual([expect.stringMatching(/PENDIENTE/)]);
    writeFileSync(join(root, "src/releases/v0.2.0.md"), draft.replace(/PENDIENTE: [^\n]+/, "Exportar pizarras."));
    expect(checkNotes(root, "0.2.0")).toEqual([]);
    expect(body(root, "0.2.0").startsWith("### Fecha: 01/12/2026")).toBe(true);
  });
});
