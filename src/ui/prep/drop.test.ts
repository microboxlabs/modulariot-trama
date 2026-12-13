import { describe, expect, it, vi } from "vitest";
import { emptyBoard } from "../../board/document";
import { prepNode, type PrepNode } from "../../board/prep";
import type { DroppedFile } from "../drops";
import { routeDrop, sourceName, sourceTitle } from "./drop";
import { dropOnBoard, type DropTarget } from "./FileDrop";

const file = (name: string): DroppedFile => ({ token: `t/${name}`, name, size: 10, image: name.endsWith(".png") });

describe("drop routing", () => {
  it("leaves every file to the composer when the drop is not on the board", () => {
    const files = [file("viajes.xlsx"), file("foto.png")];
    expect(routeDrop(files, false, null)).toEqual({ loads: [], rest: files });
  });

  it("loads data files into new sources and leaves the rest to the composer", () => {
    const plan = routeDrop([file("viajes.xlsx"), file("foto.png"), file("tarifas.csv")], true, null);
    expect(plan.loads.map((l) => [l.file.name, l.into])).toEqual([["viajes.xlsx", null], ["tarifas.csv", null]]);
    expect(plan.rest.map((f) => f.name)).toEqual(["foto.png"]);
  });

  it("replaces the file source under the point with the first data file", () => {
    const plan = routeDrop([file("viajes.csv"), file("otro.csv")], true, "s1");
    expect(plan.loads.map((l) => l.into)).toEqual(["s1", null]);
  });

  it("names a source from the file name", () => {
    expect(sourceTitle("viajes_marzo-2026.xlsx")).toBe("Viajes marzo 2026");
    expect(sourceName("Viajes Marzo (copia).xlsx", new Set())).toBe("viajes_marzo_copia");
    expect(sourceName("Planificación.csv", new Set(["planificacion"]))).toBe("planificacion_2");
    expect(sourceName("2026 ventas.csv", new Set())).toBe("f_2026_ventas");
    expect(sourceName("....csv", new Set())).toBe("fuente");
  });
});

describe("dropOnBoard", () => {
  function target(under: string | null) {
    const doc = emptyBoard("B");
    doc.nodes.s1 = { ...prepNode("source", { name: "viajes", title: "Viajes", origin: { type: "file" } }, 0, 0, 1), id: "s1" } as PrepNode;
    doc.nodes.s2 = { ...prepNode("source", { name: "desde_consulta", title: "Consulta", origin: { type: "query" } }, 0, 0, 2), id: "s2" } as PrepNode;
    const added: { at: { x: number; y: number }; name: string }[] = [];
    const t = {
      view: {
        worldAt: (c: { x: number; y: number }) => ({ x: c.x * 2, y: c.y * 2 }),
        sourceAt: () => under,
        addPrep: (_k: string, at: { x: number; y: number }, spec: (taken: ReadonlySet<string>) => { name: string }) => {
          added.push({ at, name: spec(new Set(["viajes"])).name });
          return `new${added.length}`;
        },
      },
      store: { get: () => doc },
      prep: { setDoc: vi.fn(), loadFile: vi.fn(() => Promise.resolve(null)), run: vi.fn(() => Promise.resolve({ runId: null })) },
    };
    return { t: t as unknown as DropTarget & { prep: typeof t.prep }, added };
  }

  it("creates a source at the drop point, loads it and runs it", async () => {
    const { t, added } = target(null);
    const rest = dropOnBoard({ x: 10, y: 20, files: [file("viajes.csv"), file("foto.png")] }, true, t, () => {});
    expect(rest.map((f) => f.name)).toEqual(["foto.png"]);
    expect(added).toEqual([{ at: { x: 20, y: 40 }, name: "viajes_2" }]);
    await vi.waitFor(() => expect(t.prep.run).toHaveBeenCalledWith({ nodes: ["new1"] }));
    expect(t.prep.loadFile).toHaveBeenCalledWith("new1", { token: "t/viajes.csv" }, "viajes.csv");
  });

  it("replaces a file source's content, but not a source fed by a query", async () => {
    const onFile = target("s1");
    dropOnBoard({ x: 0, y: 0, files: [file("nuevo.xlsx")] }, true, onFile.t, () => {});
    expect(onFile.added).toEqual([]);
    await vi.waitFor(() => expect(onFile.t.prep.loadFile).toHaveBeenCalledWith("s1", { token: "t/nuevo.xlsx" }, "nuevo.xlsx"));

    const onQuery = target("s2");
    dropOnBoard({ x: 0, y: 0, files: [file("nuevo.xlsx")] }, true, onQuery.t, () => {});
    expect(onQuery.added.map((a) => a.name)).toEqual(["nuevo"]);
  });

  it("leaves a drop off the board to the composer", () => {
    const { t, added } = target(null);
    const files = [file("viajes.csv")];
    expect(dropOnBoard({ x: 0, y: 0, files }, false, t, () => {})).toBe(files);
    expect(added).toEqual([]);
  });
});
