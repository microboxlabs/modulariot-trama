import { describe, expect, it } from "vitest";
import { stateColor } from "./color";
import { durationText, fieldRow, fieldRows, fieldSchema, isEmpty, sinceText } from "./fields";

const now = Date.parse("2026-11-30T12:00:00Z");
const f = (o: Record<string, unknown>) => fieldSchema.parse(o);

describe("detail fields", () => {
  it("labels, units and number formats", () => {
    expect(fieldRow(f({ column: "speed", label: "Velocidad", unit: "km/h" }), { speed: 72 }, undefined, now)).toEqual({ label: "Velocidad", value: "72 km/h" });
  });

  it("shows the excess over a limit in red and within it in green", () => {
    const speed = f({ column: "speed", label: "Velocidad", unit: "km/h", limit: "speed_limit" });
    expect(fieldRow(speed, { speed: 72, speed_limit: 60 }, undefined, now)).toEqual({ label: "Velocidad", value: "72 km/h · 12 km/h por encima del límite", color: stateColor("critico") });
    expect(fieldRow(speed, { speed: 50, speed_limit: 60 }, undefined, now)!.color).toBe(stateColor("ok"));
    expect(fieldRow(speed, { speed: 50 }, undefined, now)!.color).toBeUndefined();
  });

  it("maps values to text and pills, and hides a value mapped to empty text", () => {
    const cond = f({ column: "c", format: "pill", values: [{ value: "0", text: "Estable", state: "ok" }, { value: "4", text: "Código negro", state: "critico" }] });
    expect(fieldRow(cond, { c: 4 }, undefined, now)).toEqual({ label: "c", value: "Código negro", color: stateColor("critico") });
    expect(fieldRow(cond, { c: 2 }, undefined, now)).toEqual({ label: "c", value: "2", color: stateColor(null) });
    const engine = f({ column: "e", values: [{ value: "off", text: "Motor apagado" }, { value: "on", text: "" }] });
    expect(fieldRow(engine, { e: "Off" }, undefined, now)!.value).toBe("Motor apagado");
    expect(fieldRow(engine, { e: "On" }, undefined, now)).toBeNull();
  });

  it("hides null, empty text, lists and objects unless told to show them", () => {
    for (const v of [null, undefined, "", "[]", "{}", [], {}]) expect(isEmpty(v)).toBe(true);
    expect(isEmpty(0)).toBe(false);
    expect(fieldRow(f({ column: "x" }), { x: "[]" }, undefined, now)).toBeNull();
    expect(fieldRow(f({ column: "x", empty: "show" }), { x: null }, undefined, now)).toEqual({ label: "x", value: "—" });
    expect(fieldRows({ a: 1, b: null, c: [] }, [], [], now, ["a", "b", "c"]).map((r) => r.label)).toEqual(["a"]);
  });

  it("formats lists of objects, dates, durations, words and a second column", () => {
    const list = f({ column: "s", format: "list", item: "symptom_name", values: [{ value: "Speed Limit", text: "Exceso de límite de velocidad" }] });
    expect(fieldRow(list, { s: JSON.stringify([{ symptom_name: "Speed Limit", icu_condition: 3 }, { symptom_name: "Night Driving", icu_condition: 1 }]) }, undefined, now)!.value).toBe("Exceso de límite de velocidad, Night Driving");
    expect(fieldRow(f({ column: "t", format: "datetime" }), { t: "2026-11-30T11:05:00Z" }, undefined, now)!.value).toMatch(/^30\/11\/2026 \d\d:05$/);
    expect(fieldRow(f({ column: "t", format: "datetime" }), { t: "2026-11-30" }, undefined, now)!.value).toBe("30/11/2026");
    expect(fieldRow(f({ column: "t", format: "relative" }), { t: "2026-11-30T11:48:00Z" }, undefined, now)!.value).toBe("hace 12 min");
    expect(fieldRow(f({ column: "d", format: "duration" }), { d: 7500 }, undefined, now)!.value).toBe("2 h 5 min");
    expect(fieldRow(f({ column: "p", format: "words" }), { p: "GPS_Norte-sur" }, undefined, now)!.value).toBe("GPS Norte sur");
    const signal = f({ column: "s", with: "since", values: [{ value: "offline", text: "Sin señal" }] });
    expect(fieldRow(signal, { s: "offline", since: "2026-11-30T11:48:00Z" }, undefined, now)!.value).toBe("Sin señal · hace 12 min");
    expect(fieldRow(f({ column: "l", unit: "km/h", with: "zone" }), { l: 90, zone: "interurbana" }, undefined, now)!.value).toBe("90 km/h · interurbana");
  });

  it("tells ages and durations as the platform does", () => {
    expect(sinceText(now - 30_000, now)).toBe("hace 1 min");
    expect(sinceText(now - 90 * 60_000, now)).toBe("hace 90 min");
    expect(sinceText(now - 150 * 60_000, now)).toBe("hace 3 h");
    expect([45, 720, 3600, 90_000].map(durationText)).toEqual(["45 s", "12 min", "1 h", "1 d 1 h"]);
  });
});
