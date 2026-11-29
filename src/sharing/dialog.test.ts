import { describe, expect, it } from "vitest";
import { emptyBoard } from "../board/document";
import type { Info, ShareDetail } from "./contract";
import { boardDigest, parseEmails, screenOf, statusLine, whoCanOpen } from "./dialog";

const info = { devAuth: true } as Info;
const share = { id: "S", version: 3, updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(), connections: [] } as unknown as ShareDetail;

describe("share dialog", () => {
  it("parses emails from typed or pasted text", () => {
    expect(parseEmails("Ana@Example.com, luis@example.com; ana@example.com  malo")).toEqual({ emails: ["ana@example.com", "luis@example.com"], invalid: ["malo"] });
    expect(parseEmails("  ")).toEqual({ emails: [], invalid: [] });
  });

  it("says who can open the link", () => {
    expect(whoCanOpen("solo_yo", 0)).toBe("Solo tú puedes abrir el enlace.");
    expect(whoCanOpen("solo_yo", 2)).toBe("Solo tú y las personas invitadas pueden abrir el enlace.");
    expect(whoCanOpen("organizacion", 1)).toBe("Tu organización y la persona invitada pueden abrir el enlace.");
    expect(whoCanOpen("enlace", 4)).toBe("Cualquiera con el enlace puede abrirla.");
  });

  it("shows the published version and how long ago", () => {
    expect(statusLine(share)).toBe("Publicado · versión 3 · hace 5 minutos");
  });

  it("picks the screen from the session and the share", () => {
    const doc = emptyBoard("Planta");
    expect(screenOf({ status: "unconfigured" }, undefined, doc, undefined, true).kind).toBe("unconfigured");
    expect(screenOf({ status: "unreachable", message: "x" }, undefined, doc, undefined, true)).toEqual({ kind: "unreachable", message: "x" });
    expect(screenOf({ status: "signedOut", info }, undefined, doc, undefined, true)).toEqual({ kind: "signedOut", dev: true });
    expect(screenOf({ status: "signedOut", info }, undefined, doc, undefined, false)).toEqual({ kind: "signedOut", dev: false });
    const ready = { status: "ready" as const, info, me: { sub: "a", tenant: null, email: null, name: "A" }, dev: true };
    expect(screenOf(ready, undefined, doc, undefined, true).kind).toBe("loading");
    expect(screenOf(ready, null, doc, undefined, true).kind).toBe("unpublished");
    expect(screenOf(ready, share, doc, { ...doc, updatedAt: "2020-01-01T00:00:00Z" }, true)).toMatchObject({ kind: "published", changed: false });
    expect(screenOf(ready, share, { ...doc, title: "Otra" }, doc, true)).toMatchObject({ kind: "published", changed: true });
  });

  it("compares boards by content, not by key order or times", () => {
    const a = emptyBoard("Planta");
    const b = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(a).reverse())));
    expect(boardDigest(a)).toBe(boardDigest({ ...b, updatedAt: "2030-01-01T00:00:00Z" }));
  });
});
