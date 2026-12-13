import { describe, expect, it } from "vitest";
import { ago, cellCols, cellRow, rowLines } from "./cells";

describe("card cells", () => {
  it("says how long ago a time was", () => {
    const now = 1_000_000_000;
    expect([0, 500, 12_000, 125_000, 7_200_000, 3 * 86_400_000].map((d) => ago(now - d, now))).toEqual(["ahora", "ahora", "hace 12 s", "hace 2 min", "hace 2 h", "hace 3 d"]);
    expect(ago(now + 300_000, now)).toBe("en 5 min");
  });

  it("formats numbers, times and text like the table", () => {
    const r = { columns: ["n", "t", "x"], rows: [{ n: "1234.5", t: "2026-11-29T10:00:00Z", x: "" }] };
    const cols = cellCols(r);
    const now = Date.parse("2026-11-29T10:30:00Z");
    expect(cellRow("n", "1234.5", cols[0], { unit: "kg", now }).value).toBe("1.234,5 kg");
    expect(cellRow("t", "2026-11-29T10:00:00Z", cols[1], { now, relative: true }).value).toBe("hace 30 min");
    expect(rowLines(r.rows[0], cols, now).map((l) => l.value)[2]).toBe("—");
    expect(cellRow("anio", 2021, { name: "anio", type: "number", decimals: 0 }, { now }).value).toBe("2021");
    expect(cellRow("desde", "2026-06-15", { name: "desde", type: "time", decimals: 0 }, { now })).toEqual({ label: "desde", value: "15/06/2026", title: "15/06/2026" });
    expect(cellRow("hasta", "2026-06-15T08:30:00", { name: "hasta", type: "time", decimals: 0 }, { now }).value).toMatch(/08:30$/);
  });
});
