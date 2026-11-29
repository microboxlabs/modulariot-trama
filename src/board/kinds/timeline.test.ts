import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Reading } from "../../live/data";
import { duration, kind as timeline, MAX_LANES, MAX_SPANS, type TimelineSpec } from "./timeline";
import type { Frame } from "./types";

const AT = "2026-11-29T10:00:00Z";
const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {}), at = AT): Reading => ({ columns, rows, at, rowCount: rows.length, truncated: false });

const spec = (over: Partial<TimelineSpec> = {}): TimelineSpec => timeline.schema.parse({ key: "u", time: "t", state: "e", ...over });

const minute = (i: number) => new Date(Date.UTC(2026, 10, 29, 9, i)).toISOString();

function fakeCtx(): CanvasRenderingContext2D {
  const target: Record<string, unknown> = { measureText: (t: string) => ({ width: t.length * 6 }), globalAlpha: 1 };
  return new Proxy(target, {
    get: (o, k: string) => (k in o ? o[k] : () => undefined),
    set: (o, k: string, v) => {
      o[k] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

beforeAll(() => {
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => fakeCtx() }), documentElement: { dataset: {} } });
});

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 560, h: 320, body: { x: 0, y: 32, w: 560, h: 288 }, px: 1, lod: "near", t: 10, dt: 1 / 60, reduced: false, hover: null, ...over });

describe("timeline spec", () => {
  it("fills defaults and refuses unknown fields", () => {
    expect(spec()).toEqual({ key: "u", time: "t", end: null, state: "e", value: null, label: "", unit: "", decimals: null, window: "auto", sort: "name", rules: [] });
    expect(timeline.schema.safeParse({ key: "u", time: "t", color: "x" }).success).toBe(false);
    expect(timeline.schema.safeParse({ key: "u" }).success).toBe(false);
  });

  it("parses and draws its own sample", () => {
    const { spec: s, reading: r } = timeline.sample(1);
    const parsed = timeline.schema.parse(s);
    const m = timeline.update(null, r, parsed, 0);
    expect(m.lanes.size).toBe(12);
    expect(() => timeline.draw(fakeCtx(), m, parsed, frame())).not.toThrow();
    expect(() => timeline.draw(fakeCtx(), m, parsed, frame({ lod: "far", body: { x: 0, y: 0, w: 560, h: 320 }, px: 4 }))).not.toThrow();
  });
});

describe("timeline update", () => {
  it("runs each state until the next row of its unit and the last one until the reading", () => {
    const r = reading([
      { u: "A", t: minute(0), e: "en ruta" },
      { u: "A", t: minute(20), e: "sin señal" },
      { u: "B", t: minute(5), e: "detenido" },
    ]);
    const m = timeline.update(null, r, spec(), 0);
    const a = m.lanes.get("A")!.spans;
    expect(a.map((sp) => [sp.state, sp.end, sp.open])).toEqual([
      ["ok", Date.parse(minute(20)), false],
      ["critico", Date.parse(AT), true],
    ]);
    expect(m.lanes.get("B")!.current?.state).toBe("aviso");
    expect(timeline.summary(m, spec())).toContain("ahora 1 en crítico (A)");
  });

  it("takes an end column, rules on a value and other texts as categories", () => {
    const r = reading([{ u: "A", t: minute(0), f: minute(0), e: "inspección", v: "9.5" }]);
    const m = timeline.update(null, r, spec({ end: "f", value: "v", rules: [{ min: 8, max: null, state: "critico" }] }), 0);
    const sp = m.lanes.get("A")!.spans[0];
    expect(sp.end).toBe(sp.start);
    expect(sp.state).toBe("critico");
    const plain = timeline.update(null, reading([{ u: "A", t: minute(0), e: "inspección" }]), spec(), 0);
    expect(plain.lanes.get("A")!.spans[0].state).toBeNull();
  });

  it("marks only new spans as entering and slides the window to the reading time", () => {
    const s = spec({ window: "1h" });
    const a = timeline.update(null, reading([{ u: "A", t: minute(0), e: "en ruta" }]), s, 1);
    expect(a.lanes.get("A")!.spans[0].bornAt).toBe(-Infinity);
    const b = timeline.update(a, reading([{ u: "A", t: minute(0), e: "en ruta" }, { u: "A", t: minute(30), e: "detenido" }], undefined, "2026-11-29T10:05:00Z"), s, 7);
    expect(b.lanes.get("A")!.spans.map((sp) => sp.bornAt)).toEqual([-Infinity, 7]);
    expect(b.x.thi).toBe(Date.parse("2026-11-29T10:05:00Z"));
    expect(b.x.thi - b.x.tlo).toBe(3_600_000);
    expect(b.x.lo).toBe(Date.parse(AT) - 3_600_000);
  });

  it("orders lanes by name or critical first and caps lanes and spans", () => {
    const r = reading([{ u: "B", t: minute(0), e: "ok" }, { u: "A", t: minute(0), e: "ok" }, { u: "C", t: minute(0), e: "crítico" }]);
    expect(timeline.update(null, r, spec(), 0).order).toEqual(["A", "B", "C"]);
    expect(timeline.update(null, r, spec({ sort: "state" }), 0).order).toEqual(["C", "A", "B"]);
    const many = Array.from({ length: MAX_SPANS + 10 }, (_, i) => ({ u: `U-${i % (MAX_LANES + 20)}`, t: new Date(Date.UTC(2026, 10, 29) + i * 1000).toISOString(), e: i % 2 ? "ok" : "aviso" }));
    const m = timeline.update(null, reading(many), spec(), 0);
    expect(m.lanes.size).toBe(MAX_LANES);
    expect(m.dropped).toBe(10);
  });

  it("handles a missing column and empty readings", () => {
    expect(timeline.update(null, reading([{ u: "A", t: minute(0) }]), spec(), 0).missing).toBe("e");
    expect(timeline.summary(timeline.update(null, reading([], ["u", "t", "e"]), spec(), 0), spec())).toMatch(/sin datos/);
  });
});

describe("timeline hover", () => {
  it("finds the interval under the pointer", () => {
    const s = spec();
    const m = timeline.update(null, reading([{ u: "A", t: minute(0), e: "en ruta" }, { u: "A", t: minute(30), e: "detenido" }]), s, 0);
    const f = frame({ reduced: true });
    timeline.draw(fakeCtx(), m, s, f);
    const hit = timeline.hit(m, s, f, { x: 500, y: 32 + 6 + 20 + 40 });
    expect(hit).toBe(`A|${Date.parse(minute(30))}`);
  });

  it("formats durations", () => {
    expect(duration(45_000)).toBe("45 s");
    expect(duration(12 * 60_000)).toBe("12 min");
    expect(duration(185 * 60_000)).toBe("3 h 05 min");
    expect(duration(52 * 3_600_000)).toBe("2 d 4 h");
  });
});

describe("timeline repeats", () => {
  it("joins rows that repeat the state of the row before", () => {
    const r = reading([
      { u: "A", t: minute(0), e: "en ruta" },
      { u: "A", t: minute(10), e: "en ruta" },
      { u: "A", t: minute(20), e: "detenido" },
    ]);
    const spans = timeline.update(null, r, spec(), 0).lanes.get("A")!.spans;
    expect(spans.map((sp) => [sp.start, sp.end])).toEqual([
      [Date.parse(minute(0)), Date.parse(minute(20))],
      [Date.parse(minute(20)), Date.parse(AT)],
    ]);
  });
});
