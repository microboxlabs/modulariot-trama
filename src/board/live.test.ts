import { describe, expect, it } from "vitest";
import type { QueryState } from "../live/client";
import { drawLive, frameOf, layoutScale, levelOf, qualityMark, tileBox, waitingLines, type Level, type LiveEntry } from "./live";
import { fakeCtx } from "./kinds/fakectx";

const zooms = (w: number, h: number, ks: number[]) => {
  let prev: Level | undefined;
  return ks.map((k) => (prev = levelOf(w, h, k, prev)));
};

describe("levelOf", () => {
  it("keeps a large node near while it has room on screen", () => {
    expect(levelOf(880, 560, 1)).toBe("near");
    expect(levelOf(880, 560, 0.57)).toBe("near");
    expect(levelOf(880, 560, 0.35)).toBe("near");
    expect(levelOf(880, 560, 0.25)).toBe("far");
    expect(levelOf(880, 560, 0.17)).toBe("far");
    expect(levelOf(880, 560, 0.12)).toBe("tile");
  });

  it("uses the shorter side, and the node's own size at the text zoom when it is small", () => {
    expect(levelOf(1200, 200, 0.8)).toBe("near");
    expect(levelOf(1200, 200, 0.6)).toBe("far");
    expect(levelOf(260, 180, 1)).toBe("near");
    expect(levelOf(260, 180, 0.75)).toBe("near");
    expect(levelOf(260, 180, 0.7)).toBe("far");
    expect(levelOf(260, 180, 0.45)).toBe("tile");
  });

  it("does not flicker at a threshold", () => {
    const out = zooms(880, 560, [0.34, 0.32, 0.33, 0.32, 0.31, 0.3, 0.33, 0.34, 0.35]);
    expect(out).toEqual(["near", "near", "near", "near", "near", "far", "far", "far", "near"]);
    const low = zooms(880, 560, [0.17, 0.16, 0.155, 0.15, 0.16, 0.165, 0.175]);
    expect(low).toEqual(["far", "far", "far", "tile", "tile", "tile", "far"]);
  });
});

describe("near layout", () => {
  it("lays out larger below the text zoom so 12-unit text stays 9 px on screen", () => {
    expect(layoutScale("near", 1)).toBe(1);
    expect(layoutScale("far", 0.3)).toBe(1);
    const g = layoutScale("near", 0.5);
    expect(12 * g * 0.5).toBeCloseTo(9);
    const f = frameOf({ w: 900, h: 600, px: 2, k: 0.5, level: "near", t: 0, dt: 0, reduced: true, hover: { x: 300, y: 150 } }, g);
    expect(f).toMatchObject({ w: 600, h: 400, lod: "near", body: { y: 32, h: 368 }, hover: { x: 200, y: 100 } });
    expect(f.px).toBeCloseTo(1 / 0.75);
  });

  it("puts tiles below the scaled header in near view and below the title in far view", () => {
    expect(tileBox("near", 900, 600, 0.5)).toEqual({ x: 0, y: 48, w: 900, h: 552 });
    const far = tileBox("far", 900, 600, 0.2);
    expect(far.y).toBeGreaterThan(0);
    expect(far.y + far.h).toBe(600);
  });
});

describe("waitingLines", () => {
  const at = Date.parse("2026-11-29T10:00:00Z");
  const base: QueryState = { key: "k", status: "cargando", paused: false, everySeconds: 30, timeoutSeconds: 20, origin: "none" };
  const timeout = { at: "", kind: "limit", stage: "timeout", message: "The statement did not finish within 20 seconds" };

  it("says a view waits for a run with its elapsed time, or in line", () => {
    expect(waitingLines("cargando", base, at)).toEqual(["Cargando…"]);
    expect(waitingLines("cargando", { ...base, runningSince: new Date(at - 14_000).toISOString() }, at)).toEqual(["Consultando… 14 s"]);
    expect(waitingLines("cargando", { ...base, queued: true }, at)).toEqual(["En cola…"]);
  });

  it("keeps a timeout and how to raise it while the next run goes", () => {
    const failed = { ...base, status: "error" as const, error: timeout };
    expect(waitingLines("error", failed, at)).toEqual(["La consulta no terminó en 20 s", "Sube el límite de tiempo en el nodo de consulta, hasta 120 s"]);
    expect(waitingLines("error", { ...failed, runningSince: new Date(at - 8_000).toISOString() }, at)).toEqual(["La consulta no terminó en 20 s", "Consultando… 8 s"]);
  });
});

describe("quality mark", () => {
  const reading = (quality?: "example" | "sample") => ({ columns: ["n"], rows: [{ n: 1 }], at: "2026-12-13T12:00:00Z", rowCount: 1, truncated: false, ...(quality ? { quality } : {}) });
  const state = (quality?: "example" | "sample") => ({ status: "vivo", origin: "live", reading: reading(quality), readingAt: new Date().toISOString(), everySeconds: 60 }) as unknown as QueryState;
  const entry = (quality?: "example" | "sample"): LiveEntry =>
    ({ view: { kind: "kpi", spec: {} }, info: { label: "Indicador", title: () => "Kilos" }, kind: { draw: () => false }, spec: {}, reading: reading(quality), model: null, changedAt: 0 }) as unknown as LiveEntry;

  function paint(level: Level, quality?: "example" | "sample") {
    const texts: string[] = [];
    const rects: [number, number, number, number][] = [];
    const ctx = fakeCtx();
    const base = ctx as unknown as Record<string, unknown>;
    base.fillText = (t: string) => texts.push(t);
    base.fillRect = (x: number, y: number, w: number, h: number) => rects.push([x, y, w, h]);
    const k = level === "near" ? 1 : 0.4;
    drawLive(ctx, entry(quality), state(quality), { w: 320, h: 200, px: 1 / k, k, level, t: 0, dt: 0, reduced: true, hover: null });
    return { texts, rule: rects.some(([x, y, w, h]) => x === 0 && y === 0 && w === 320 && h === 3) };
  }

  it("writes a title that does not fit on two lines", () => {
    const title = "Cambio de participación propia, celdas de 2000 inscripciones o más (puntos)";
    const texts: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as Record<string, unknown>).fillText = (t: string) => texts.push(t);
    const long = { ...entry(), info: { label: "Enjambre", title: () => title } } as unknown as LiveEntry;
    drawLive(ctx, long, state(), { w: 320, h: 200, px: 1, k: 1, level: "near", t: 0, dt: 0, reduced: true, hover: null });
    const at = texts.findIndex((t) => title.startsWith(t) && t.length < title.length);
    expect(`${texts[at]} ${texts[at + 1]}`).toBe(title);
  });

  it("names example and sample rows", () => {
    expect(qualityMark(state("example"))).toBe("Ejemplo");
    expect(qualityMark(state("sample"))).toBe("Muestra");
    expect(qualityMark(state())).toBeNull();
  });

  it("puts the word where the state label goes and a hatched rule on top, near and far", () => {
    const near = paint("near", "example");
    expect(near.texts).toContain("Ejemplo");
    expect(near.rule).toBe(true);
    expect(paint("far", "sample").rule).toBe(true);
    const plain = paint("near");
    expect(plain.texts).not.toContain("Ejemplo");
    expect(plain.rule).toBe(false);
  });
});
