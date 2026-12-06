import { describe, expect, it } from "vitest";
import type { BoardDoc } from "../board/document";
import type { Reading } from "../live/data";
import { boardData, fitData, readAtText } from "./snapshot";

const reading = (n: number, at = "2026-12-05T17:32:00.000Z"): Reading => ({
  columns: ["v", "texto"],
  rows: Array.from({ length: n }, (_, i) => ({ v: i, texto: "x".repeat(40) })),
  at,
  rowCount: n,
  truncated: false,
});

describe("fitData", () => {
  it("keeps readings that fit as they are", () => {
    const data = { a: reading(3) };
    expect(fitData(data, 10_000)).toEqual(data);
  });

  it("cuts the largest reading first and says so", () => {
    const out = fitData({ big: reading(400), small: reading(5) }, 12_000);
    expect(out.small).toEqual(reading(5));
    expect(out.big.truncated).toBe(true);
    expect(out.big.rows.length).toBeLessThan(400);
    expect(out.big.rows[0]).toEqual({ v: 0, texto: "x".repeat(40) });
    expect(new TextEncoder().encode(JSON.stringify(out)).length).toBeLessThanOrEqual(12_100);
  });

  it("drops a single row that does not fit", () => {
    expect(fitData({ a: reading(1) }, 10)).toEqual({});
  });
});

describe("readAtText", () => {
  it("says the day and time, and the year when it is not this one", () => {
    const at = new Date(2026, 11, 5, 14, 32);
    expect(readAtText(at.toISOString(), new Date(2026, 11, 6))).toBe("Datos del 5 dic, 14:32");
    expect(readAtText(at.toISOString(), new Date(2027, 0, 2))).toBe("Datos del 5 dic 2026, 14:32");
    expect(readAtText("no")).toBe("Datos sin fecha");
  });
});

describe("boardData", () => {
  it("reads the queries query nodes hold", async () => {
    const doc = {
      nodes: { a: { id: "a", kind: "query", queryId: "q_a" }, b: { id: "b", kind: "query", queryId: "q_b" }, n: { id: "n", kind: "note" } },
      queries: { q_a: { statement: "a" }, q_b: { statement: "b" }, q_c: { statement: "c" } },
    } as unknown as BoardDoc;
    const data = await boardData(doc, async (q) => (q.statement === "a" ? { reading: reading(1) } as never : null));
    expect(Object.keys(data)).toEqual(["q_a"]);
  });
});
