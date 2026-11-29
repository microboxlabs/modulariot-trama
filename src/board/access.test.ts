import { describe, expect, it } from "vitest";
import { allowedEntries, can, keyAction, type BoardAction } from "./access";
import { boardStatus } from "../live/client";

const EDITS: BoardAction[] = ["move", "resize", "connect", "delete", "add", "paste", "editText", "editQuery", "editView", "attach", "undo"];
const READS: BoardAction[] = ["select", "navigate", "interact", "expand", "refresh", "copy"];

describe("view mode", () => {
  it("allows every action while editing", () => {
    for (const a of [...EDITS, ...READS]) expect(can("edit", a)).toBe(true);
  });

  it("keeps reading and navigating and refuses every edit", () => {
    for (const a of READS) expect(can("view", a)).toBe(true);
    for (const a of EDITS) expect(can("view", a)).toBe(false);
  });

  it("refuses the keyboard edits and keeps zoom, pan, select and copy", () => {
    const refused = (key: string, mod = false, code?: string) => {
      const a = keyAction({ key, mod, code });
      return a !== null && !can("view", a);
    };
    for (const [key, mod] of [["Backspace", false], ["Delete", false], ["ArrowLeft", false], ["v", true], ["d", true], ["i", true], ["z", true], ["y", true]] as const) {
      expect(refused(key, mod), key).toBe(true);
    }
    for (const [key, mod, code] of [["0", true], ["=", true], ["-", true], ["a", true], ["c", true], ["Escape", false], [" ", false, "Space"]] as const) {
      expect(refused(key, mod, code), key).toBe(false);
    }
    expect(keyAction({ key: "k", mod: true })).toBeNull();
    expect(keyAction({ key: "l", mod: true, shift: true })).toBe("attach");
    expect(keyAction({ key: "l", mod: true })).toBeNull();
  });

  it("drops the menu entries that edit and the separators they leave", () => {
    const entries = [
      { label: "Desplegar", needs: "expand" as const },
      { label: "Actualizar ahora", needs: "refresh" as const },
      { label: "Pausar", needs: "editQuery" as const },
      "sep" as const,
      { label: "Eliminar consulta", needs: "delete" as const },
    ];
    expect(allowedEntries("view", entries).map((e) => (e === "sep" ? e : e.label))).toEqual(["Desplegar", "Actualizar ahora"]);
    expect(allowedEntries("edit", entries)).toHaveLength(5);
    expect(allowedEntries("view", [{ heading: "Ver como", needs: "editView" as const }, "sep" as const, { label: "Eliminar vista", needs: "delete" as const }])).toEqual([]);
  });
});

describe("board live state", () => {
  it("names the worst state of the running queries", () => {
    expect(boardStatus([])).toBeNull();
    expect(boardStatus([{ status: "vivo", paused: false }, { status: "cargando", paused: false }])?.label).toBe("Cargando");
    expect(boardStatus([{ status: "vivo", paused: false }, { status: "error", paused: false }])).toEqual({ label: "1 consulta con problemas", tone: "bad" });
    expect(boardStatus([{ status: "vivo", paused: false }, { status: "error", paused: true }])).toEqual({ label: "En vivo", tone: "ok" });
    expect(boardStatus([{ status: "vivo", paused: true }])?.label).toBe("En pausa");
  });
});
