import { describe, expect, it, vi } from "vitest";
import { emptyBoard } from "../board/document";
import type { DirectoryEntry, Info, ShareDetail } from "./contract";
import { ShareError } from "./api";
import { accessOptions, boardDigest, COPY_LABEL, invitees, parseEmails, principalKey, problemOf, screenOf, SHARE_FAILED, statusLine, suggestions, whoCanOpen } from "./dialog";

const info = { devAuth: true } as Info;
const share = { id: "S", version: 3, updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(), connections: [] } as unknown as ShareDetail;

describe("share dialog", () => {
  it("sends a non-member to the platform's invitations", () => {
    const outside = new ShareError(422, "invitee_not_member", "x", { email: "ana@example.com", organization: "Planta Norte", teamUrl: "https://platform.example.com/team" });
    expect(problemOf(outside, "Otra")).toEqual({ text: "No es miembro de Planta Norte. Invítale a la organización desde ModularIoT.", link: "https://platform.example.com/team" });
    expect(problemOf(new ShareError(422, "invitee_not_member", "x"), "Planta Sur")).toEqual({ text: "No es miembro de Planta Sur. Invítale a la organización desde ModularIoT.", link: null });
    expect(problemOf(new Error("falló"), null)).toEqual({ text: "falló", link: null });
  });

  it("shows server messages written for people and hides raw ones", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(problemOf(new ShareError(413, "body_too_large", "La pizarra pesa más de 4 MB."), null).text).toBe("La pizarra pesa más de 4 MB.");
    expect(problemOf(new ShareError(0, "unreachable", "No se pudo contactar al servidor de compartir."), null).text).toBe("No se pudo contactar al servidor de compartir.");
    expect(problemOf(new ShareError(400, "invalid_request", "JSON no válido: unknown field `data`"), null)).toEqual({ text: SHARE_FAILED, link: null });
    expect(problemOf(new ShareError(502, "http", "El servidor respondió 502."), null).text).toBe(SHARE_FAILED);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("unknown field `data`"));
    log.mockRestore();
  });

  it("parses emails from typed or pasted text", () => {
    expect(parseEmails("Ana@Example.com, luis@example.com; ana@example.com  malo")).toEqual({ emails: ["ana@example.com", "luis@example.com"], invalid: ["malo"] });
    expect(parseEmails("  ")).toEqual({ emails: [], invalid: [] });
  });

  it("says who can open the link and labels the copy button by access", () => {
    expect(whoCanOpen("solo_yo", 0)).toBe("Solo tú puedes abrir este enlace.");
    expect(whoCanOpen("solo_yo", 2)).toBe("Solo tú y quienes invitaste pueden abrir este enlace.");
    expect(whoCanOpen("organizacion", 1, "Planta Norte")).toBe("Quienes inicien sesión en Planta Norte pueden abrir este enlace.");
    expect(whoCanOpen("enlace", 4)).toBe("Cualquier persona con el enlace puede abrirlo.");
    expect(COPY_LABEL).toEqual({ solo_yo: "Copiar enlace privado", organizacion: "Copiar enlace de la organización", enlace: "Copiar enlace público" });
    expect(accessOptions(null).map((o) => o.label)).toEqual(["Solo personas invitadas", "Tu organización", "Cualquier persona con el enlace"]);
    expect(accessOptions("Planta Norte")[1].label).toBe("Planta Norte");
  });

  it("shows how long ago it was published", () => {
    expect(statusLine(share)).toBe("Publicado · hace 5 minutos");
  });

  it("suggests the typed email first, then people and teams without access", () => {
    const found: DirectoryEntry[] = [
      { type: "person", email: "ana@example.com", name: "Ana Pérez" },
      { type: "person", email: "luis@example.com", name: "luis@example.com" },
      { type: "team", id: "ops", name: "Operaciones", members: 4 },
      { type: "team", id: "fin", name: "Finanzas", members: null },
    ];
    const rows = suggestions("nueva@example.com", found, new Set(["e:ana@example.com"]));
    expect(rows.map((r) => [r.title, r.detail])).toEqual([
      ["Invitar a nueva@example.com", "Por correo electrónico"],
      ["luis@example.com", "Por correo electrónico"],
      ["Operaciones", "Equipo · 4 personas"],
      ["Finanzas", "Equipo"],
    ]);
    expect(suggestions("ana@example.com", found, new Set(["e:ana@example.com"]))[0].typed).toBe(false);
    expect(suggestions("ana", [], new Set())).toEqual([]);
    const picked = rows.map((r) => r.principal);
    expect(invitees(picked)).toEqual({ emails: ["nueva@example.com", "luis@example.com"], teams: ["ops", "fin"] });
    expect(principalKey({ type: "team", team: "ops", name: null, role: "lector", invitedAt: "" })).toBe("t:ops");
  });

  it("picks the screen from the session and the share", () => {
    const doc = emptyBoard("Planta");
    expect(screenOf({ status: "unconfigured" }, undefined, doc, undefined, true).kind).toBe("unconfigured");
    expect(screenOf({ status: "unreachable", message: "x" }, undefined, doc, undefined, true)).toEqual({ kind: "unreachable", message: "x" });
    expect(screenOf({ status: "signedOut", info }, undefined, doc, undefined, true)).toEqual({ kind: "signedOut", dev: true });
    expect(screenOf({ status: "signedOut", info }, undefined, doc, undefined, false)).toEqual({ kind: "signedOut", dev: false });
    const ready = { status: "ready" as const, info, me: { sub: "a", tenant: null, tenantName: null, teams: [], email: null, name: "A" }, dev: true };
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
