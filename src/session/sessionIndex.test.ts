import { describe, expect, it } from "vitest";
import { MAX_RECORDS, parseIndex, titleFrom, upsert, type SessionRecord } from "./sessionIndex";

const ID = "e4bd7f67-4a5a-47c7-842e-5c7d50522efa";

describe("session index", () => {
  it("titles a session from the first line of the person's prompt, without Trama's hint", () => {
    expect(titleFrom("Haz un mapa de riesgos\n\n(Trama: trabaja en la pizarra «X», id b_1, que tengo abierta. Usa las herramientas de Trama.)")).toBe(
      "Haz un mapa de riesgos",
    );
    expect(titleFrom("x".repeat(100))).toHaveLength(80);
    expect(titleFrom("")).toBe("Conversación sin título");
  });

  it("adds new sessions first, refreshes known ones and keeps the first title", () => {
    let list: SessionRecord[] = [];
    list = upsert(list, { id: ID, app: "claude-code", at: 1, title: "Uno" });
    list = upsert(list, { id: "11111111-2222-3333-4444-555555555555", app: "codex", at: 2, title: "Dos" });
    list = upsert(list, { id: ID, app: "claude-code", at: 3, title: "Otro" });
    expect(list.map((r) => [r.title, r.startedAt, r.lastAt])).toEqual([
      ["Uno", 1, 3],
      ["Dos", 2, 2],
    ]);
  });

  it("ignores malformed ids, caps the list and survives bad files", () => {
    expect(upsert([], { id: "../x", app: "codex", at: 1 })).toEqual([]);
    let list: SessionRecord[] = [];
    for (let i = 0; i < MAX_RECORDS + 5; i++) list = upsert(list, { id: `session-${String(i).padStart(4, "0")}`, app: "codex", at: i });
    expect(list).toHaveLength(MAX_RECORDS);
    expect(list[0].id).toBe(`session-${String(MAX_RECORDS + 4).padStart(4, "0")}`);
    expect(parseIndex("{bad")).toEqual([]);
    expect(parseIndex(JSON.stringify([{ id: "../evil", app: "x", title: "t" }, list[0]]))).toEqual([list[0]]);
  });
});
