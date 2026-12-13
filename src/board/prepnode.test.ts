import { describe, expect, it } from "vitest";
import type { NodeState } from "../prep/types";
import { prepNode, type PrepNode } from "./prep";
import { drawPrepNode, farLine, prepCard, prepHit, prepLevel, sourceBody, stepCount, tableMeta, type PrepLook } from "./prepnode";

/** A context that accepts every call and keeps the texts drawn and the dashes set. */
function recorder() {
  const texts: string[] = [];
  const dashes: number[][] = [];
  const target: Record<string, unknown> = {
    measureText: (t: string) => ({ width: t.length * 6 }),
    fillText: (t: string) => void texts.push(t),
    setLineDash: (d: number[]) => void dashes.push(d),
  };
  const ctx = new Proxy(target, {
    get: (o, k) => (k in o ? o[k as string] : () => undefined),
    set: (o, k, v) => {
      o[k as string] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, texts, text: () => texts.join(" | ") };
}

const NOW = Date.parse("2026-12-10T14:05:00Z");
const columns = ["viaje_id", "camion", "salida"].map((name) => ({ name, type: "text" as const }));
const read = columns.map((c) => ({ ...c, complete: 1 }));

const file = prepNode("source", { name: "viajes_tms", title: "Viajes del TMS", origin: { type: "file", sheet: "Viajes" }, expects: { columns } }, 0, 0, 1);
const example = prepNode("source", { name: "plan", title: "Plan de consumo", origin: { type: "file" }, expects: { columns }, example: { rows: [["a", "b", "c"]] } }, 0, 0, 2);
const step = prepNode("step", { name: "viajes_limpios", title: "Limpiar fechas", technique: "clean", says: "Deja una fecha por viaje.", language: "sql", code: "select 1", key: ["viaje_id"] }, 0, 0, 3);
const table = prepNode("table", { name: "viajes_con_retorno", description: "Un viaje por fila." }, 0, 0, 4);

function look(node: PrepNode, state: NodeState | undefined, more: Partial<PrepLook> = {}): PrepLook {
  return { w: node.w, h: node.h, px: 1, k: 1, t: 0, now: NOW, reduced: false, expanded: false, node, state, changedAt: -Infinity, inputs: 1, ...more };
}

function drawn(l: PrepLook) {
  const r = recorder();
  drawPrepNode(r.ctx, l);
  return r.text();
}

const done = (s: Partial<NodeState>): NodeState => ({ status: "done", quality: "complete", ...s });

describe("prep node painter", () => {
  it("draws each source state's copy", () => {
    expect(drawn(look(file, { status: "waiting_file" }))).toContain("Falta este archivo. Arrástralo aquí.");
    expect(drawn(look(file, { status: "waiting_file" }))).toContain("viaje_id · camion · salida");
    expect(drawn(look(example, done({ quality: "example", rowsOut: 20 })))).toContain("20 filas de ejemplo. Reemplázalas arrastrando | el archivo real.");
    expect(drawn(look(example, done({ quality: "example", rowsOut: 20 })))).toContain("Ejemplo");
    expect(drawn(look(file, { status: "running", load: { id: "1", file: "viajes.xlsx" } }, { changedAt: NOW - 3000 }))).toContain("Leyendo… 3 s");
    const rows = drawn(look(file, done({ rowsOut: 9243, columns: read, at: "2026-12-10T14:02:00Z", load: { id: "1", file: "viajes.xlsx" } })));
    expect(rows).toContain("9.243 filas");
    expect(rows).toContain("viajes.xlsx · hoja Viajes");
    expect(drawn(look(file, { status: "error", error: { code: "unknown_sheet", message: "Sheet Viajes not found" } }))).toContain("Esa hoja no existe en el archivo.");
  });

  it("asks for the data engine on a file source and shows its download", () => {
    const missing = look(file, { status: "stale" }, { engine: { bytes: 31_000_000, progress: null } });
    expect(sourceBody(missing, null).kind).toBe("engine");
    expect(drawn(missing)).toContain("Descargar");
    expect(prepHit(missing, { x: 20, y: 80 })).toBe("download");
    expect(prepHit({ ...missing, engine: undefined }, { x: 20, y: 80 })).toBeNull();
    expect(drawn(look(file, { status: "stale" }, { engine: { bytes: 31_000_000, progress: 0.45 } }))).toContain("Descargando… 45 %");
  });

  it("draws each step state's count", () => {
    const at = (s: NodeState | undefined, more: Partial<PrepLook> = {}) => stepCount(look(step, s, more)).text;
    expect(at(undefined)).toBe("Sin ejecutar");
    expect(at({ status: "queued" })).toBe("En cola…");
    expect(at({ status: "running" }, { changedAt: NOW - 2000 })).toBe("Procesando… 2 s");
    expect(at({ status: "needs_review" })).toBe("Espera tu revisión");
    expect(at({ status: "error", error: { code: "unknown_column", message: "Column camion not found" } })).toBe("El código nombra una columna que no existe.");
    expect(at(done({ rowsOut: 8931 }))).toBe("8.931 filas");
    const twice = drawn(look(step, done({ rowsOut: 9000, duplicates: 69, checks: [{ ok: true, failing: 0 }, { ok: false, failing: 3 }] })));
    expect(twice).toContain("69 filas repetidas");
    expect(twice).toContain("1 por revisar");
    expect(drawn(look(step, done({ rowsOut: 10, checks: [{ ok: true, failing: 0 }, { ok: true, failing: 0 }] })))).toContain("✓ 2");
    expect(drawn(look(step, undefined))).toContain("Limpiar · 1 entrada");
  });

  it("draws a table's count, quality and readers", () => {
    expect(tableMeta(look(table, undefined), null).text).toBe("Sin datos todavía");
    const sample = look(table, done({ quality: "sample", rowsOut: 1384, columns: read, at: "2026-12-10T13:51:00Z" }));
    expect(drawn(sample)).toContain("Muestra");
    expect(drawn(sample)).toContain("Ninguna pizarra la usa todavía.");
    const board = (id: string) => ({ id, title: id, picture: null, quality: undefined });
    expect(drawn({ ...sample, readers: [board("Retornos")] })).toContain("La usa 1 pizarra");
    expect(drawn({ ...sample, readers: ["a", "b", "c", "d"].map(board) })).toContain("La usan 4 | pizarras");
  });

  it("opens the board of a clicked miniature, at most three of them", () => {
    const readers = ["a", "b", "c", "d"].map((id) => ({ id, title: id, picture: null, quality: undefined }));
    const l = look(table, done({ rowsOut: 10 }), { readers });
    const y = table.h - 12 - 20;
    expect(prepHit(l, { x: 14 + 32, y })).toEqual({ board: "a" });
    expect(prepHit(l, { x: 14 + 140 + 32, y })).toEqual({ board: "c" });
    expect(prepHit(l, { x: 14 + 210 + 32, y })).toBeNull();
    expect(prepHit(l, { x: 14 + 66, y })).toBeNull();
    expect(prepHit({ ...l, k: 0.4 }, { x: 14 + 32, y })).toBeNull();
    expect(prepHit({ ...l, expanded: true }, { x: 14 + 32, y })).toBeNull();
  });

  it("switches its level of detail with the zoom", () => {
    expect([prepLevel(0.3), prepLevel(0.5), prepLevel(1)]).toEqual(["tiny", "far", "near"]);
    const s = done({ rowsOut: 8931 });
    expect(drawn(look(step, s, { k: 0.3 }))).toBe("");
    const far = drawn(look(step, s, { k: 0.5 }));
    expect(far).toContain("Limpiar fechas");
    expect(far).not.toContain("Deja una fecha por viaje.");
    expect(drawn(look(step, s))).toContain("Deja una fecha por viaje.");
    expect(farLine(look(file, { status: "waiting_file" }))).toEqual({ text: "Falta el archivo", accent: true });
  });

  it("draws an open node's header without its folded body", () => {
    const open = drawn(look(step, done({ rowsOut: 10 }), { expanded: true, w: 860, h: 520 }));
    expect(open).toContain("Limpiar fechas");
    expect(open).not.toContain("10 filas");
  });

  it("dashes a source that waits for its file and frames a table", () => {
    expect(prepCard(file, { status: "waiting_file" })).toMatchObject({ shadow: false, border: { dash: [4, 3] } });
    expect(prepCard(file, done({ rowsOut: 1 })).border).toBeNull();
    expect(prepCard(table, undefined).border?.w).toBe(1.5);
  });

  it("asks for frames while it runs and not after", () => {
    const r = recorder();
    expect(drawPrepNode(r.ctx, look(step, { status: "running" }))).toBe(true);
    expect(drawPrepNode(r.ctx, look(step, done({ rowsOut: 1 }), { changedAt: NOW - 5000 }))).toBe(false);
  });

  it("draws 200 nodes within budget", () => {
    const r = recorder();
    const states = [undefined, { status: "running" } as NodeState, done({ rowsOut: 8931, columns: read, checks: [{ ok: true, failing: 0 }] })];
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      const node = [file, step, table][i % 3];
      drawPrepNode(r.ctx, look(node, states[i % 3]));
    }
    expect(performance.now() - t0).toBeLessThan(50);
  });
});
