import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kind as map, MAX_UNITS, overlaps, type MapSpec } from "./map";
import { parseSpec } from "./index";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({
  columns,
  rows,
  at: "2026-11-29T10:00:00Z",
  rowCount: rows.length,
  truncated: false,
});

const spec = (over: Partial<MapSpec> = {}): MapSpec => ({
  key: "u", lat: "lat", lon: "lon", time: null, state: null, value: null, heading: null,
  name: null,
  label: "", unit: "", decimals: null, rules: [], states: [], inactive: [], trail: 4, outline: "none", basemap: "esquematico", traffic: false, formats: [], actions: [], detail: { columns: null, lookup: null, fields: [] }, facets: [], filter: [], layers: [], marker: { style: "auto", speed: null, condition: null, lostSignal: null, engineOff: null }, ...over,
});

function fakeCtx(): CanvasRenderingContext2D {
  const state: Record<string | symbol, unknown> = {};
  return new Proxy(state, {
    get(target, prop) {
      if (prop === "measureText") return (text: string) => ({ width: text.length * 6 });
      if (prop in target) return target[prop];
      return () => {};
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const frame = (over: Partial<Frame> = {}): Frame => ({
  w: 560, h: 380, body: { x: 0, y: 32, w: 560, h: 348 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over,
});

const at = (u: string, lat: number, lon: number, extra: Record<string, unknown> = {}) => ({ u, lat: String(lat), lon: String(lon), ...extra });

describe("map", () => {
  it("keeps units by key, moves them and grows their trail up to its length", () => {
    let m = map.update(null, reading([at("A", -33, -70), at("B", -34, -71)]), spec(), 0);
    expect(m.ents.size).toBe(2);
    for (let i = 1; i <= 6; i++) m = map.update(m, reading([at("A", -33 - i * 0.01, -70), at("B", -34, -71)]), spec(), i * 10);
    const a = m.ents.get("A")!;
    expect(a.pos).toEqual([-70, -33.06]);
    expect(a.trail).toHaveLength(4);
    expect(a.movedAt).toBe(60);
    expect(m.ents.get("B")!.trail).toHaveLength(0);
    expect(a.heading).toBeCloseTo(180, 0);
  });

  it("fades out units that leave and drops rows without a valid position", () => {
    const m = map.update(null, reading([at("A", -33, -70), at("B", -34, -71)]), spec(), 0);
    map.update(m, reading([at("A", -33, -70), { u: "C", lat: "x", lon: "-70" }, at("D", 95, 0)]), spec(), 10);
    expect(m.ents.get("B")!.goneAt).toBe(10);
    expect(m.skipped).toBe(2);
    map.draw(fakeCtx(), m, spec(), frame({ t: 20 }));
    expect(map.draw(fakeCtx(), m, spec(), frame({ t: 21, reduced: true }))).toBe(false);
    expect(m.ents.has("B")).toBe(false);
  });

  it("reads states from text or rules and pulses a unit whose state changes", () => {
    const s = spec({ state: "e" });
    const m = map.update(null, reading([at("A", -33, -70, { e: "en ruta" })]), s, 0);
    expect(m.ents.get("A")!.state).toBe("ok");
    map.update(m, reading([at("A", -33, -70, { e: "sin señal" })]), s, 5);
    expect(m.ents.get("A")).toMatchObject({ state: "critico", stateAt: 5 });
    const r = spec({ value: "v", rules: [{ min: 80, max: null, state: "aviso" }] });
    expect(map.update(null, reading([at("A", -33, -70, { v: "90" })]), r, 0).ents.get("A")!.state).toBe("aviso");
  });

  it("uses the time column for the order of fixes in one reading", () => {
    const s = spec({ time: "ts" });
    const rows = [at("A", -33.2, -70, { ts: "2026-11-29T10:02:00Z" }), at("A", -33, -70, { ts: "2026-11-29T10:00:00Z" }), at("A", -33.1, -70, { ts: "2026-11-29T10:01:00Z" })];
    const e = map.update(null, reading(rows), s, 0).ents.get("A")!;
    expect(e.pos).toEqual([-70, -33.2]);
    expect(e.trail).toEqual([[-70, -33], [-70, -33.1]]);
  });

  it("refits only when units leave the area or gather in a much smaller part", () => {
    const m = map.update(null, reading([at("A", -33, -70), at("B", -34, -71)]), spec(), 0);
    const before = [m.lat.tlo, m.lat.thi];
    map.update(m, reading([at("A", -33.1, -70.1), at("B", -33.9, -70.9)]), spec(), 10);
    expect([m.lat.tlo, m.lat.thi]).toEqual(before);
    map.update(m, reading([at("A", -30, -70), at("B", -34, -71)]), spec(), 20);
    expect(m.lat.thi).toBeGreaterThan(-30);
  });

  it("caps units, keeping flagged ones, and says so", () => {
    const rows = Array.from({ length: MAX_UNITS + 5 }, (_, i) => at(`U${i}`, -33 + (i % 100) * 0.001, -70 + i * 0.0001, { e: i === MAX_UNITS + 4 ? "crítico" : "ok" }));
    const m = map.update(null, reading(rows), spec({ state: "e" }), 0);
    expect(m.ents.size).toBe(MAX_UNITS);
    expect(m.ents.has(`U${MAX_UNITS + 4}`)).toBe(true);
    expect(map.summary(m, spec({ state: "e" }))).toMatch(/3\.000 unidades \(de 3\.005\), 1 en crítico/);
  });

  it("reports a missing column and draws at every level", () => {
    expect(map.update(null, reading([{ u: "A", lat: 1 }]), spec(), 0).missing).toBe("lon");
    const m = map.update(null, reading([at("A", -33, -70), at("B", -33.5, -70.5)]), spec(), 0);
    for (const f of [frame({ lod: "far", px: 3 }), frame({ px: 1.5 }), frame()]) expect(() => map.draw(fakeCtx(), m, spec(), f)).not.toThrow();
    expect(map.hit(m, spec(), frame(), { x: m.drawn[0].x, y: m.drawn[0].y })).toBe(m.drawn[0].key);
  });

  it("defaults to the schematic map and keeps older specs valid", () => {
    const r = parseSpec("map", { key: "u", lat: "lat", lon: "lon", outline: "none" });
    expect("spec" in r && r.spec).toMatchObject({ basemap: "esquematico", traffic: false });
    expect("problem" in parseSpec("map", { key: "u", lat: "lat", lon: "lon", basemap: "google" })).toBe(true);
    expect("spec" in parseSpec("map", { key: "u", lat: "lat", lon: "lon", basemap: "satelite_calles", traffic: true })).toBe(true);
  });

  it("draws marks where the tiled map projects them, and asks the camera for the data's area", () => {
    const s = spec({ basemap: "calles" });
    const m = map.update(null, reading([at("A", -33, -70), at("B", -34, -71)]), s, 0);
    const project = ([lon, lat]: [number, number]): [number, number] => [100 + (lon + 71) * 100, 200 + (lat + 34) * 100];
    const box = { x: 0, y: 32, w: 560, h: 348 };
    map.draw(fakeCtx(), m, s, frame({ underlay: { kind: "tiles", box, project } }));
    expect(m.drawn.find((d) => d.key === "A")).toMatchObject({ x: 200, y: 300 });
    map.draw(fakeCtx(), m, s, frame({ lod: "far", px: 3, underlay: { kind: "tiles", box: { x: 0, y: 60, w: 560, h: 320 }, project } }));
    expect(m.drawn.find((d) => d.key === "A")).toMatchObject({ x: 200, y: 300 });
    const [w, so, e, n] = map.camera!(m)!;
    expect(w).toBeLessThan(-71);
    expect(e).toBeGreaterThan(-70);
    expect(so).toBeLessThan(-34);
    expect(n).toBeGreaterThan(-33);
  });

  it("shows a hint without a token that opens Conexiones", () => {
    const s = spec({ basemap: "satelite" });
    const m = map.update(null, reading([at("A", -33, -70)]), s, 0);
    const f = frame({ underlay: { kind: "no_token" } });
    map.draw(fakeCtx(), m, s, f);
    const p = { x: m.hint!.x + 4, y: m.hint!.y + 4 };
    expect(map.hit(m, s, f, p)).not.toBeNull();
    expect(map.click!(m, s, f, p)).toEqual({ kind: "open_connections" });
    map.draw(fakeCtx(), m, s, frame());
    expect(m.hint).toBeNull();
    expect(map.click!(m, s, frame(), p)).toBe(false);
  });

  it("opens a unit's card on click, selects it and centres the camera on it", () => {
    const s = spec({ state: "e", value: "v", unit: "km/h" });
    const m = map.update(null, reading([at("A", -33, -70, { e: "en ruta", v: "42.5" }), at("B", -34, -71, { e: "aviso", v: "10" })]), s, 0);
    map.draw(fakeCtx(), m, s, frame());
    const a = m.drawn.find((d) => d.key === "A")!;
    expect(map.click!(m, s, frame(), { x: a.x + 2, y: a.y })).toEqual({ kind: "detail", key: "A" });
    expect(m.sel).toBe("A");
    expect(map.anchor!(m, "A")).toEqual({ x: a.x, y: a.y });
    const [w, so, e, n] = map.camera!(m)!;
    expect(n - so).toBeCloseTo(0.06, 3);
    expect((w + e) / 2).toBeCloseTo(-70, 3);
    map.select!(m, s, null);
    expect(m.sel).toBeNull();
    expect(map.camera!(m)![3] - map.camera!(m)![1]).toBeGreaterThan(1);
  });

  it("lists the row's columns on the card with the table's formatting", () => {
    const s = spec({ state: "e", value: "v", unit: "km/h", time: "ts", formats: [{ column: "v", rules: [{ min: 40, max: null, state: "critico" }], display: "bar", tone: false }] });
    const now = Date.parse("2026-11-29T10:05:00Z");
    const m = map.update(null, reading([at("A", -33, -70, { e: "en ruta", v: "42.5", ts: "2026-11-29T10:03:00Z", prov: "GPS-1" })]), s, 0);
    const card = map.detail!(m, s, "A", { edit: false, now })!;
    expect(card.title).toBe("A");
    expect(card.state?.label).toBe("en ruta");
    expect(card.rows.map((r) => r.label)).toEqual(["v", "ts", "prov"]);
    expect(card.rows[1]).toMatchObject({ value: "hace 2 min" });
    expect(card.rows[1].title).toBeTruthy();
    expect(card.rows[0]).toMatchObject({ value: "42,5 km/h", title: "Crítico" });
    expect(card.rows[0].color).toBeTruthy();
    const named = map.detail!(m, spec({ ...s, name: "prov", detail: { columns: ["u", "lat"], lookup: null, fields: [] } }), "A", { edit: false, now })!;
    expect(named.title).toBe("GPS-1");
    expect(named.rows.map((r) => [r.label, r.value])).toEqual([["u", "A"], ["lat", "−33"]]);
  });

  it("keeps a unit's last facts and marks them gone once it leaves the data", () => {
    const m = map.update(null, reading([at("A", -33, -70), at("B", -34, -71)]), spec(), 0);
    map.select!(m, spec(), "B");
    map.update(m, reading([at("A", -33, -70)]), spec(), 10);
    expect(map.detail!(m, spec(), "B", { edit: false, now: 0 })!.gone).toBe(true);
    expect(map.detail!(m, spec(), "Z", { edit: false, now: 0 })).toBeNull();
  });

  it("offers the spec's actions on the card and attaching the unit while editing", () => {
    const s = spec({ actions: [{ label: "Abrir ficha", kind: "open_url", url: "https://example.com/u/{u}" }, { label: "Copiar", kind: "copy", text: "{u} {falta}" }] });
    const m = map.update(null, reading([at("U 1", -33, -70)]), s, 0);
    const view = map.detail!(m, s, "U 1", { edit: false, now: 0 })!;
    expect(view.actions.map((a) => a.action)).toEqual([{ kind: "open_url", url: "https://example.com/u/U%201" }, null]);
    const edit = map.detail!(m, s, "U 1", { edit: true, now: 0 })!;
    expect(edit.actions.at(-1)).toEqual({ label: "Agregar a la conversación", action: { kind: "attach_row", column: "u", key: "U 1" } });
    expect("problem" in parseSpec("map", { key: "u", lat: "lat", lon: "lon", actions: [{ label: "x", kind: "open_url", url: "javascript:alert(1)" }] })).toBe(true);
  });

  it("maps state values to states, greys units without signal and draws them under flagged ones", () => {
    const s = spec({ state: "e", states: [{ value: "sin señal", state: "inactivo" }, { value: "detenido", state: "ok" }] });
    const m = map.update(null, reading([at("A", -33, -70, { e: "sin señal" }), at("B", -33, -70, { e: "detenido" }), at("C", -33, -70, { e: "alarma" })]), s, 0);
    expect([..."ABC"].map((k) => m.ents.get(k)!.state)).toEqual(["inactivo", "ok", "critico"]);
    expect(map.update(null, reading([at("A", -33, -70, { e: "sin señal" })]), spec({ state: "e" }), 0).ents.get("A")!.state).toBe("critico");
    map.draw(fakeCtx(), m, s, frame());
    expect(m.bubbles.map((b) => b.keys)).toEqual([["C", "B", "A"]]);
    expect(map.detail!(m, s, "A", { edit: false, now: 0 })!.state?.label).toBe("sin señal");
    expect(map.summary(m, s)).toMatch(/1 en crítico, 1 sin señal/);
  });

  it("makes units inactive by other columns before their value rules", () => {
    const rules = [{ min: 0, max: 1, state: "ok" as const }, { min: 1, max: 2, state: "aviso" as const }, { min: 2, max: null, state: "critico" as const }];
    const s = spec({ value: "c", rules, inactive: [{ column: "signal.state", values: ["offline"], label: "Sin señal" }, { column: "sensors.engine_status", values: ["false"], label: "Motor apagado" }] });
    const rows = [at("A", -33, -70, { c: 3, "signal.state": "Offline" }), at("B", -33, -70, { c: 0, "sensors.engine_status": false }), at("C", -33, -70, { c: 1, "signal.state": "online" }), at("D", -33, -70, { c: 4, "signal.state": "online" })];
    const m = map.update(null, reading(rows), s, 0);
    expect([..."ABCD"].map((k) => m.ents.get(k)!.state)).toEqual(["inactivo", "inactivo", "aviso", "critico"]);
    expect(map.detail!(m, s, "B", { edit: false, now: 0 })!.state?.label).toBe("Motor apagado");
    expect("problem" in parseSpec("map", { key: "u", lat: "lat", lon: "lon", inactive: [{ column: "x", values: [] }] })).toBe(true);
  });

  it("groups marks that overlap on screen, worst first", () => {
    const pts = [
      { key: "a", x: 0, y: 0, rank: 1 }, { key: "b", x: 5, y: 0, rank: 3 }, { key: "c", x: 9, y: 0, rank: 1 },
      { key: "d", x: 100, y: 100, rank: 1 }, { key: "e", x: 300, y: 0, rank: 2 }, { key: "f", x: 303, y: 2, rank: 2 },
    ];
    expect(overlaps(pts, 8)).toEqual([["b", "a", "c"], ["e", "f"]]);
    expect(overlaps(pts.slice(3, 4), 8)).toEqual([]);
  });

  it("folds overlapping units into a bubble that zooms to them or lists them", () => {
    const s = spec({ state: "e" });
    const rows = [at("A", -33, -70, { e: "ok" }), at("B", -33.0005, -70.0005, { e: "crítico" }), at("C", -34, -71, { e: "ok" })];
    const m = map.update(null, reading(rows), s, 0);
    map.draw(fakeCtx(), m, s, frame({ reduced: true }));
    expect(m.bubbles.map((b) => b.keys)).toEqual([["B", "A"]]);
    expect(m.drawn.map((d) => d.key)).toEqual(["C"]);
    const b = m.bubbles[0];
    expect(map.anchor!(m, "A")).toEqual({ x: b.x, y: b.y });
    expect(map.hit(m, s, frame(), b)).toBe("\u0000bubble:B");
    expect(map.click!(m, s, frame(), b)).toBe(true);
    const [, so, , n] = map.camera!(m)!;
    expect(n - so).toBeCloseTo(0.02, 3);
    const project = ([lon, lat]: [number, number]): [number, number] => [100 + lon, 100 + lat];
    const tiles = (follow: boolean) => frame({ reduced: true, underlay: { kind: "tiles", box: { x: 0, y: 32, w: 560, h: 348 }, project, follow } });
    const t = map.update(null, reading(rows), s, 0);
    map.draw(fakeCtx(), t, s, tiles(false));
    expect(map.click!(t, s, tiles(false), t.bubbles[0])).toEqual({ kind: "pick", keys: ["B", "A", "C"] });
    const same = map.update(null, reading([at("A", -33, -70), at("B", -33, -70)]), spec(), 0);
    map.draw(fakeCtx(), same, spec(), frame({ reduced: true }));
    expect(map.click!(same, spec(), frame(), same.bubbles[0])).toEqual({ kind: "pick", keys: ["A", "B"] });
  });

  it("fades units into a bubble and stops drawing once it settles", () => {
    const s = spec();
    const m = map.update(null, reading([at("A", -33, -70), at("B", -33, -70)]), s, 0);
    expect(map.draw(fakeCtx(), m, s, frame({ t: 100 }))).toBe(true);
    expect(map.draw(fakeCtx(), m, s, frame({ t: 101 }))).toBe(false);
  });
  it("draws ModularIoT pins: hit on the drop, clusters of pins, the platform's card and no redraw at rest", () => {
    const marker = { style: "modulariot" as const, speed: "sl", condition: "c", lostSignal: { column: "sig", values: ["offline"] }, engineOff: { column: "eng", values: ["off"] } };
    const s = spec({ marker, heading: "h", value: "c", rules: [{ min: 0, max: 1, state: "ok", label: "Estable" }, { min: 1, max: null, state: "critico", label: "Crítico" }] });
    const rows = [at("A", -33, -70, { sl: 4, c: 1, h: 90, eng: "on" }), at("B", -33.0002, -70.0002, { sl: 2, c: 3, sig: "offline", eng: "off" }), at("C", -34, -71, { sl: null, c: 0, eng: "Off", h: 0 })];
    const m = map.update(null, reading(rows), s, 0);
    expect([...m.ents.values()].map((e) => [e.key, e.state, e.pin?.lost, e.pin?.off])).toEqual([["A", "critico", false, false], ["B", "inactivo", true, false], ["C", "inactivo", false, true]]);
    map.draw(fakeCtx(), m, s, frame({ t: 1000 }));
    const f = frame({ t: 1001 });
    expect(map.draw(fakeCtx(), m, s, f)).toBe(false);
    expect(m.bubbles.map((b) => b.keys)).toEqual([["A", "B"]]);
    const c = m.drawn.find((d) => d.key === "C")!;
    expect(c.h).toBeGreaterThan(20);
    expect(map.hit(m, s, f, { x: c.x, y: c.y - c.h! * 0.45 })).toBe("C");
    expect(map.hit(m, s, f, { x: c.x + c.h! * 0.45, y: c.y - c.h! * 0.45 })).toBeNull();
    expect(map.detail!(m, s, "C", { edit: false, now: 0 })!.state).toEqual({ label: "Motor apagado", color: expect.any(String) });
    expect(map.detail!(m, s, "C", { edit: false, now: 0 })!.rows.map((r) => r.label)).toContain("eng");
    expect(map.detail!(m, s, "B", { edit: false, now: 0 })!.rows.map((r) => r.label)).not.toContain("eng");
  });
});
