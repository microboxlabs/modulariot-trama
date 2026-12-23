import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Reading } from "../../live/data";
import { actionUrl, fillTemplate, kind as table, MAX_ROWS, type TableModel, type TableSpec } from "./table";
import type { Frame } from "./types";

function fakeCtx(): CanvasRenderingContext2D {
  const calls = { n: 0 };
  return new Proxy({} as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop === "measureText") return (text: string) => ({ width: text.length * 6 });
      if (prop === "__calls") return calls.n;
      if (prop in target) return target[prop];
      return () => {
        calls.n++;
      };
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

beforeAll(() => {
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => fakeCtx() }), documentElement: { dataset: {} } });
});

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

function parseSpec(_id: string, raw: unknown): { spec: Record<string, unknown> } | { problem: string } {
  const r = table.schema.safeParse(raw);
  return r.success ? { spec: r.data } : { problem: r.error.message };
}

const spec = (over: Partial<TableSpec> = {}): TableSpec => {
  const r = parseSpec("table", { key: "unidad", value: "temp", ...over });
  if (!("spec" in r)) throw new Error(r.problem);
  return r.spec as TableSpec;
};

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 520, h: 320, body: { x: 0, y: 32, w: 520, h: 288 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over });

const units = (temps: Record<string, string>) => reading(Object.entries(temps).map(([unidad, temp]) => ({ unidad, zona: "Norte", temp, ts: "2026-11-29T10:00:00Z" })));

describe("table spec", () => {
  it("fills defaults and refuses unknown fields", () => {
    expect(parseSpec("table", {})).toEqual({ spec: { key: null, value: null, columns: null, sort: null, desc: true, label: "", unit: "", decimals: null, rules: [], formats: [], actions: [] } });
    expect(parseSpec("table", { color: "red" })).toHaveProperty("problem");
    expect(parseSpec("table", { columns: [] })).toHaveProperty("problem");
  });
});

describe("table update", () => {
  it("sorts by the value column, descending, and reads numeric text", () => {
    const m = table.update(null, units({ a: "1.50", b: "12.25", c: "3" }), spec(), 0);
    expect(m.order).toEqual(["b", "c", "a"]);
    expect(m.cols.find((c) => c.name === "temp")).toMatchObject({ type: "number", decimals: 2 });
  });

  it("keeps a code column as written", () => {
    const r = reading([{ pedido: "2108475", monto: "295768000" }, { pedido: "2108500", monto: "38104000" }]);
    const m = table.update(null, r, spec({ key: null, value: null, formats: [{ column: "pedido", rules: [], display: "code", tone: false }] }), 0);
    expect(m.cols.find((c) => c.name === "pedido")).toMatchObject({ type: "text" });
    expect(m.cols.find((c) => c.name === "monto")).toMatchObject({ type: "number" });
  });

  it("shows a date as a date and a datetime with its time", () => {
    const r = reading([{ equipo: "MOV0001", desde: "2026-06-15", hasta: "2026-12-14T08:30:00" }]);
    const m = table.update(null, r, spec({ key: "desde", value: null }), 0);
    expect(m.cols.map((c) => [c.name, c.type, c.dates])).toEqual([["equipo", "text", false], ["desde", "time", true], ["hasta", "time", false]]);
    expect(table.summary(m, spec({ key: "desde", value: null }))).toContain("15/06/2026");
    expect(table.summary(table.update(null, r, spec({ key: "hasta", value: null }), 0), spec({ key: "hasta", value: null }))).toContain("08:30");
    const days = reading([{ dia: "2026-06-15" }, { dia: "2026-06-16" }]);
    expect(table.summary(table.update(null, days, spec({ key: "dia", value: null }), 0), spec({ key: "dia", value: null }))).toContain("16/06/2026");
  });

  it("keeps rows by key: new rows enter, missing rows leave, changed cells are marked", () => {
    const a = table.update(null, units({ a: "1", b: "2" }), spec(), 1);
    const b = table.update(a, units({ b: "5", c: "3" }), spec(), 2);
    expect(b).toBe(a);
    expect(b.order).toEqual(["b", "c"]);
    expect(b.rows.get("c")!.bornAt).toBe(2);
    expect(b.rows.get("b")!.bornAt).toBe(-Infinity);
    const ti = b.cols.findIndex((c) => c.name === "temp");
    expect(b.rows.get("b")!.changedAt[ti]).toBe(2);
    expect(b.marks.get("a")!.phase).toBe("exit");
    expect(b.marks.get("c")!.phase).toBe("enter");
  });

  it("keys duplicate rows apart when there is no key column", () => {
    const r = reading([{ x: "a", v: 1 }, { x: "a", v: 1 }, { x: "b", v: 2 }]);
    const m = table.update(null, r, spec({ key: null, value: null }), 0);
    expect(m.rows.size).toBe(3);
  });

  it("gives states from rules and counts them in the summary", () => {
    const rules = [{ min: 8, max: null, state: "critico" as const }, { min: 6, max: 8, state: "aviso" as const }];
    const m = table.update(null, units({ a: "9.1", b: "6.5", c: "2.0" }), spec({ rules, unit: "°C", label: "Unidades" }), 0);
    expect(m.rows.get("a")!.state).toBe("critico");
    expect(table.summary(m, spec({ rules, unit: "°C", label: "Unidades" }))).toBe(
      "Tabla «Unidades»: 3 filas, ordenadas por temp ↓; primeras: a (9,1 °C), b (6,5 °C), c (2,0 °C); 1 en crítico, 1 en aviso.",
    );
  });

  it("handles empty rows, one row and a missing column", () => {
    const empty = table.update(null, reading([], ["unidad", "temp"]), spec(), 0);
    expect(table.summary(empty, spec())).toMatch(/sin datos/);
    const one = table.update(null, units({ a: "4" }), spec(), 0);
    expect(one.order).toEqual(["a"]);
    const missing = table.update(null, reading([{ unidad: "a" }]), spec(), 0);
    expect(missing.missing).toBe("temp");
    expect(table.summary(missing, spec())).toMatch(/falta la columna «temp»/);
  });

  it("caps the rows it reads and says so", () => {
    const rows = Array.from({ length: MAX_ROWS + 300 }, (_, i) => ({ unidad: `U${i}`, temp: String(i % 97) }));
    const m = table.update(null, reading(rows), spec(), 0);
    expect(m.rows.size).toBe(MAX_ROWS);
    expect(table.summary(m, spec())).toContain(`de ${(MAX_ROWS + 300).toLocaleString("de-DE")} leídas`);
  });
});

describe("table draw", () => {
  it("draws near, mid and far, and idles once rows settle", () => {
    const m = table.update(null, units({ a: "1", b: "2" }), spec(), 0);
    const ctx = fakeCtx();
    expect(table.draw(ctx, m, spec(), frame({ t: 0.1 }))).toBe(true);
    expect(table.draw(ctx, m, spec(), frame({ t: 10 }))).toBe(false);
    expect(() => table.draw(ctx, m, spec(), frame({ t: 10, px: 1.5 }))).not.toThrow();
    expect(() => table.draw(ctx, m, spec(), frame({ t: 10, lod: "far", body: { x: 0, y: 0, w: 520, h: 320 } }))).not.toThrow();
    const missing = table.update(null, reading([{ unidad: "a" }]), spec(), 0);
    expect(table.draw(ctx, missing, spec(), frame())).toBe(false);
  });

  it("hits rows and headers and sorts on a header click", () => {
    const m: TableModel = table.update(null, units({ a: "1", b: "2" }), spec(), 0);
    const f = frame({ t: 10 });
    table.draw(fakeCtx(), m, spec(), f);
    expect(table.hit(m, spec(), f, { x: 30, y: 32 + 24 + 5 })).toBe("row:b");
    expect(table.hit(m, spec(), f, { x: 20, y: 40 })).toBe("col:unidad");
    expect(table.click!(m, spec(), f, { x: 20, y: 40 })).toBe(true);
    expect(m.sortBy).toBe("unidad");
    expect(m.order).toEqual(["b", "a"]);
    table.click!(m, spec(), f, { x: 20, y: 40 });
    expect(m.order).toEqual(["a", "b"]);
    const next = table.update(m, units({ a: "1", b: "3" }), spec(), 11);
    expect(next.sortBy).toBe("unidad");
  });

  it("narrows text columns before it cuts a number", () => {
    const rows = [{ proveedor: "Agencia de Aduanas Rara Limitada", semestre: "segundo semestre de 2026", monto: 21950123456, facturas: 28 }];
    const s = spec({ key: "proveedor", value: "monto" });
    const out: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as { fillText: (t: string) => void }).fillText = (t) => void out.push(t);
    table.draw(ctx, table.update(null, reading(rows), s, 0), s, frame({ t: 10, w: 300, body: { x: 0, y: 32, w: 300, h: 288 } }));
    expect(out).toContain("21.950.123.456");
  });

  it("puts a header that does not fit on two lines instead of cutting it", () => {
    const rows = [{ proveedor: "Taruka", "Participación del gasto (%)": 36, "Acumulado del gasto (%)": 66.9 }];
    const s = spec({ key: "proveedor", value: undefined });
    const out: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as { fillText: (t: string) => void }).fillText = (t) => void out.push(t);
    table.draw(ctx, table.update(null, reading(rows), s, 0), s, frame({ t: 10, w: 260, body: { x: 0, y: 32, w: 260, h: 288 } }));
    expect(out).toEqual(expect.arrayContaining(["Participación del gasto", "(%)"]));
  });

  it("drops the last columns before it cuts a header word or a number", () => {
    const rows = [{ Puesto: 1, Nombre: "Orvik Motor Works", Clase: "A", "Gasto (MM$)": 406405, "Participación (%)": 36, "Acumulado (%)": 36, Facturas: 155, "Grupo de compras": "V01" }];
    const s = spec({ key: "Nombre", value: undefined });
    const out: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as { fillText: (t: string) => void }).fillText = (t) => void out.push(t);
    table.draw(ctx, table.update(null, reading(rows), s, 0), s, frame({ t: 10, w: 600, body: { x: 0, y: 32, w: 600, h: 288 } }));
    expect(out).toEqual(expect.arrayContaining(["Puesto", "Clase", "Facturas", "406.405"]));
  });

  it("puts headers on two lines before it cuts a text cell", () => {
    const rows = [{ Segmento: "Comerciales livianos", "Cambio frente al mes anterior (puntos)": 1.7, "Cambio frente al promedio de 3 meses (puntos)": 1.3 }];
    const s = spec({ key: "Segmento", value: undefined });
    const out: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as { fillText: (t: string) => void }).fillText = (t) => void out.push(t);
    table.draw(ctx, table.update(null, reading(rows), s, 0), s, frame({ t: 10, w: 492, body: { x: 0, y: 32, w: 492, h: 288 } }));
    expect(out).toContain("Comerciales livianos");
  });

  it("keeps the value column when it drops columns", () => {
    const rows = [{ Marca: "ORVIK", Unidades: 690, "Participación": 4.8, Promedio: 6.1, Efecto: -1.3 }];
    const s = spec({ key: "Marca", value: "Efecto" });
    const out: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as { fillText: (t: string) => void }).fillText = (t) => void out.push(t);
    table.draw(ctx, table.update(null, reading(rows), s, 0), s, frame({ t: 10, w: 300, body: { x: 0, y: 32, w: 300, h: 288 } }));
    expect(out.some((t) => t.startsWith("Efecto"))).toBe(true);
  });

  it("keeps the reading's order when its value column is hidden", () => {
    const rows = [{ Marca: "TARUKA", signo: -1 }, { Marca: "VELKA", signo: 1 }, { Marca: "ORVIK", signo: -1 }];
    const s = spec({ key: "Marca", value: "signo", columns: ["Marca"], rules: [{ min: null, max: 0, state: "critico" }, { min: 0, max: null, state: "ok" }] });
    const m = table.update(null, reading(rows), s, 0);
    expect(m.order).toEqual(["TARUKA", "VELKA", "ORVIK"]);
    expect(table.summary(m, s)).not.toContain("ordenadas por");
    expect([...m.rows.values()].map((r) => r.state)).toEqual(["critico", "ok", "critico"]);
  });

  it("keeps a tone pill's text whole", () => {
    const rows = [
      { Marca: "VALDEN", Tipo: "Competencia", "Cambio frente al mes anterior (puntos)": 1.3, "Efecto para las marcas propias (puntos)": -1.1 },
      { Marca: "ORVIK", Tipo: "Propia", "Cambio frente al mes anterior (puntos)": -2.1, "Efecto para las marcas propias (puntos)": -1.3 },
    ];
    const s = spec({ key: "Marca", value: undefined, formats: [{ column: "Tipo", rules: [], display: "text", tone: true }] });
    const out: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as { fillText: (t: string) => void }).fillText = (t) => void out.push(t);
    table.draw(ctx, table.update(null, reading(rows), s, 0), s, frame({ t: 10, w: 500, body: { x: 0, y: 32, w: 500, h: 288 } }));
    expect(out).toContain("Competencia");
  });

  it("updates and draws 5,000 rows quickly", () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ unidad: `U${i}`, zona: `Z${i % 7}`, temp: ((i * 37) % 1000 / 10).toFixed(1), ts: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString() }));
    const t0 = performance.now();
    const m = table.update(null, reading(rows), spec(), 0);
    table.update(m, reading(rows.map((r, i) => (i % 10 ? r : { ...r, temp: "50.5" }))), spec(), 1);
    for (let i = 0; i < 30; i++) table.draw(fakeCtx(), m, spec(), frame({ t: 1 + i / 60 }));
    expect(performance.now() - t0).toBeLessThan(1500);
  });

  it("has a sample its schema accepts that moves with the step", () => {
    const a = table.sample(0);
    const b = table.sample(3);
    expect(parseSpec("table", a.spec)).toHaveProperty("spec");
    expect(a.reading.rows).not.toEqual(b.reading.rows);
  });
});

describe("table scroll", () => {
  const many = () => units(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`U-${i}`, String(i)])));

  it("scrolls within the rows, refuses past the ends and glides there", () => {
    const m = table.update(null, many(), spec(), 0);
    const f = frame({ t: 10 });
    expect(table.scroll!(m, spec(), f, -50)).toBe(false);
    expect(table.scroll!(m, spec(), f, 22 * 5)).toBe(true);
    expect(m.top).toBeCloseTo(5);
    expect(table.scroll!(m, spec(), f, 1e6)).toBe(true);
    const end = m.top;
    expect(end).toBeLessThan(40);
    expect(table.scroll!(m, spec(), f, 100)).toBe(false);
    for (let i = 0; i < 120; i++) table.draw(fakeCtx(), m, spec(), frame({ t: 10 + i / 60 }));
    expect(m.topNow).toBeCloseTo(end);
    expect(table.draw(fakeCtx(), m, spec(), frame({ t: 20 }))).toBe(false);
  });

  it("hovers the scrolled row and does not scroll at far zoom", () => {
    const m = table.update(null, many(), spec(), 0);
    m.top = m.topNow = 10;
    const f = frame({ t: 10, hover: { x: 100, y: 32 + 24 + 22 * 0.5 } });
    expect(table.hit(m, spec(), f, f.hover!)).toBe(`row:${m.order[10]}`);
    expect(table.scroll!(m, spec(), frame({ lod: "far" }), 50)).toBe(false);
  });

  it("clamps the offset when rows leave", () => {
    const m = table.update(null, many(), spec(), 0);
    m.top = m.topNow = 30;
    table.update(m, units({ a: "1", b: "2" }), spec(), 1);
    table.draw(fakeCtx(), m, spec(), frame({ t: 30, reduced: true }));
    expect(m.top).toBe(0);
  });
});

describe("table formats", () => {
  const rules = [{ min: 8, max: null, state: "critico" as const }, { min: 6, max: 8, state: "aviso" as const }];

  it("gives each formatted cell its state and counts them in the summary", () => {
    const sp = spec({ formats: [{ column: "temp", rules, display: "bar", tone: false }] });
    const m = table.update(null, units({ a: "9", b: "7", c: "1" }), sp, 0);
    const ti = m.cols.findIndex((c) => c.name === "temp");
    expect(["a", "b", "c"].map((k) => m.rows.get(k)!.cellStates[ti])).toEqual(["critico", "aviso", null]);
    expect(m.extents.get("temp")).toEqual([0, 9]);
    expect(table.summary(m, sp)).toContain("temp: 1 en crítico, 1 en aviso");
    expect(() => table.draw(fakeCtx(), m, sp, frame({ t: 10 }))).not.toThrow();
  });

  it("keeps one tone per distinct value across readings", () => {
    const sp = spec({ formats: [{ column: "zona", rules: [], display: "text", tone: true }] });
    const rows = (zonas: string[]) => reading(zonas.map((zona, i) => ({ unidad: `U${i}`, zona, temp: "1" })));
    const m = table.update(null, rows(["Sur", "Norte"]), sp, 0);
    const tones = m.tones.get("zona")!;
    const norte = tones.color("Norte");
    table.update(m, rows(["Centro", "Norte", "Sur"]), sp, 1);
    expect(tones.color("Norte")).toBe(norte);
    expect(tones.slot("Norte")).toBe(0);
    expect(tones.slot("Centro")).toBe(2);
  });

  it("refuses non-http links, more than four actions and unknown format fields", () => {
    const open = (url: string) => ({ label: "Abrir", kind: "open_url", url });
    expect(parseSpec("table", { actions: [open("javascript:alert(1)")] })).toHaveProperty("problem");
    expect(parseSpec("table", { actions: [open("https://example.com/{unidad}")] })).toHaveProperty("spec");
    expect(parseSpec("table", { actions: Array.from({ length: 5 }, () => open("https://example.com/")) })).toHaveProperty("problem");
    expect(parseSpec("table", { formats: [{ column: "temp", color: "#f00" }] })).toHaveProperty("problem");
  });
});

describe("table row actions", () => {
  it("fills templates, encoding URL values and refusing unknown columns", () => {
    const row = { unidad: "U 10/b", zona: "Sur" };
    expect(fillTemplate("{unidad} en {zona}", row, false)).toBe("U 10/b en Sur");
    expect(actionUrl("https://example.com/u/{unidad}?z={zona}", row)).toBe("https://example.com/u/U%2010%2Fb?z=Sur");
    expect(actionUrl("https://example.com/{falta}", row)).toBeNull();
    expect(actionUrl("http{unidad}", { unidad: "javascript:1" })).toBeNull();
  });

  const actSpec = (actions: TableSpec["actions"]) => spec({ actions });
  const actAt = (m: TableModel) => ({ x: 520 - 20, y: 32 + 24 + 22 * 0.5 + 22 * m.order.indexOf("b") });

  it("shows the button on the hovered row and runs the only action", () => {
    const sp = actSpec([{ label: "Abrir", kind: "open_url", url: "https://example.com/u/{unidad}" }]);
    const m = table.update(null, units({ a: "1", b: "2" }), sp, 0);
    const f = frame({ t: 10, edit: false });
    expect(table.hit(m, sp, f, actAt(m))).toBe("act:b");
    expect(table.hit(m, sp, f, { x: 30, y: actAt(m).y })).toBe("row:b");
    expect(table.click!(m, sp, f, actAt(m))).toEqual({ kind: "open_url", url: "https://example.com/u/b" });
    expect(() => table.draw(fakeCtx(), m, sp, frame({ t: 10, hover: actAt(m) }))).not.toThrow();
  });

  it("offers a menu with the row attach while editing, naming only the key", () => {
    const sp = actSpec([{ label: "Copiar", kind: "copy", text: "{unidad}: {temp}" }]);
    const m = table.update(null, units({ a: "1", b: "2" }), sp, 0);
    const r = table.click!(m, sp, frame({ t: 10, edit: true }), actAt(m));
    expect(r).toEqual({
      kind: "menu",
      items: [
        { label: "Copiar", action: { kind: "copy", text: "b: 2" }, hint: undefined },
        { label: "Agregar fila a la conversación", action: { kind: "attach_row", column: "unidad", key: "b" } },
      ],
    });
  });

  it("has no button without actions in view mode, and only the attach while editing", () => {
    const sp = spec();
    const m = table.update(null, units({ a: "1", b: "2" }), sp, 0);
    expect(table.hit(m, sp, frame({ t: 10 }), actAt(m))).toBe("row:b");
    expect(table.click!(m, sp, frame({ t: 10, edit: true }), actAt(m))).toEqual({ kind: "attach_row", column: "unidad", key: "b" });
    expect(table.click!(m, spec({ key: null }), frame({ t: 10, edit: true }), actAt(m))).toBe(false);
  });
});
