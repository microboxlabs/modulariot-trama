import { describe, expect, it } from "vitest";
import type { BoardQuery } from "./document";
import { drawQueryNode, type QueryLook } from "./querynode";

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

const query = (paused: boolean) => ({ connectionId: "c", kind: "HTTP_GET", path: "a/b", parameters: [], refresh: { everySeconds: 300 }, paused }) as unknown as BoardQuery;
const look = (paused: boolean): QueryLook => ({
  w: 200, h: 48, px: 1, k: 1, t: 1, reduced: false, expanded: false, query: query(paused), connection: undefined, status: "cargando", state: undefined, now: 0,
});

describe("query node", () => {
  it("pulses while loading, but not when paused before its first run", () => {
    expect(drawQueryNode(fakeCtx(), look(false))).toBe(true);
    expect(drawQueryNode(fakeCtx(), look(true))).toBe(false);
  });

  it("does not ask for frames while a live query runs; its seconds tick on a slower clock", () => {
    const running = { ...look(false), status: "vivo" as const, state: { runningSince: new Date().toISOString() } as unknown as QueryLook["state"] };
    expect(drawQueryNode(fakeCtx(), running)).toBe(false);
  });
});
