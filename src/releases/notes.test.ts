import { describe, expect, it } from "vitest";
import { bundledNotes, compareVersions, notesUpTo, parseNote, shouldShowAfterUpdate } from "./notes";

describe("bundled release notes", () => {
  it("orders versions numerically", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });

  it("drops the title and reads the date", () => {
    const note = parseNote("0.2.0", "# Release Notes v0.2.0 — ModularIoT Trama\n\n### Fecha: 01/12/2026\n\n## Novedades\n\n- Algo");
    expect(note).toEqual({ version: "0.2.0", date: "01/12/2026", body: "## Novedades\n\n- Algo" });
  });

  it("lists the files newest first and hides versions after the installed one", () => {
    const notes = bundledNotes({ "./v0.1.0.md": "# a", "./v0.10.0.md": "# b", "./v0.2.0.md": "# c", "./other.md": "# d" });
    expect(notes.map((n) => n.version)).toEqual(["0.10.0", "0.2.0", "0.1.0"]);
    expect(notesUpTo("0.2.0", notes).map((n) => n.version)).toEqual(["0.2.0", "0.1.0"]);
  });

  it("ships notes for the current version", () => {
    expect(bundledNotes().some((n) => n.version === __APP_VERSION__)).toBe(true);
  });

  it("opens once after an update, not on a first install", () => {
    expect(shouldShowAfterUpdate("0.2.0", null)).toBe(false);
    expect(shouldShowAfterUpdate("0.2.0", "0.1.0")).toBe(true);
    expect(shouldShowAfterUpdate("0.2.0", "0.2.0")).toBe(false);
  });
});
