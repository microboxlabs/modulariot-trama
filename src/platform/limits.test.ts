import { describe, expect, it } from "vitest";
import { emptyBoard, type BoardDoc } from "../board/document";
import { BoardStore } from "../board/store";
import type { KeyValue } from "../sharing/organizations";
import { boardsRefusal, dataNodeCount, dataNodesRefusal, editRefusal, lastPlan, planInForce, refreshFloor } from "./limits";
import { parsePlan } from "./plan";
import { geoTemplate, withRefreshFloor } from "./template";

const FREE = parsePlan({ tier: "FREE", source: "DEFAULT", limits: { members: 1, boards: 3, nodesPerBoard: 5, minRefreshSeconds: 60, sharedBoards: 1, invitedReaders: 3 } })!;
const ENTERPRISE = parsePlan({ tier: "ENTERPRISE", source: "MANUAL", limits: { members: null, boards: null, nodesPerBoard: null, minRefreshSeconds: null } })!;

function withDataNodes(n: number): BoardDoc {
  const doc = emptyBoard();
  for (let i = 0; i < n; i++) {
    doc.queries[`q${i}`] = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 10 } };
    doc.nodes[`n${i}`] = { id: `n${i}`, kind: "query", queryId: `q${i}`, x: 0, y: 0, w: 1, h: 1, z: 0, spec: {} };
  }
  doc.nodes.note = { id: "note", kind: "note", x: 0, y: 0, w: 1, h: 1, z: 0, spec: { text: "nota" } };
  return doc;
}

const addDataNode = (d: BoardDoc) => {
  d.queries.extra = { connectionId: "c", kind: "SQL", statement: "select 2", parameters: [], refresh: { everySeconds: 60 } };
  d.nodes.extra = { id: "extra", kind: "query", queryId: "extra", x: 0, y: 0, w: 1, h: 1, z: 0, spec: {} };
};

function memory(): KeyValue {
  const kept = new Map<string, string>();
  return { get: (k) => kept.get(k) ?? null, set: (k, v) => void kept.set(k, v) };
}

describe("plan limits", () => {
  it("stops a new board at the limit and names the plan", () => {
    expect(boardsRefusal(FREE, 2)).toBeNull();
    expect(boardsRefusal(FREE, 3)).toMatchObject({ limit: "boards", allowed: 3, tier: "FREE", message: "Tu plan Free permite 3 pizarras. Mejora tu plan para crear más." });
    expect(boardsRefusal(FREE, 7)?.limit).toBe("boards");
  });

  it("treats a missing or null limit, and an unknown plan, as unlimited", () => {
    expect(boardsRefusal(ENTERPRISE, 10_000)).toBeNull();
    expect(dataNodesRefusal(ENTERPRISE, withDataNodes(500), 3)).toBeNull();
    expect(boardsRefusal(null, 10_000)).toBeNull();
    const thin = parsePlan({ tier: "FREE", limits: {} })!;
    expect(boardsRefusal(thin, 99)).toBeNull();
    expect(refreshFloor(ENTERPRISE)).toBe(10);
    expect(refreshFloor(parsePlan({ tier: "FREE", limits: { minRefreshSeconds: 999_999 } }))).toBe(86_400);
    expect(refreshFloor(null)).toBe(10);
  });

  it("counts data nodes per board and refuses the ones over the limit", () => {
    expect(dataNodeCount(withDataNodes(4))).toBe(4);
    expect(dataNodesRefusal(FREE, withDataNodes(4), 1)).toBeNull();
    expect(dataNodesRefusal(FREE, withDataNodes(4), 3)?.message).toBe("Tu plan Free permite 5 nodos de datos por pizarra. Mejora tu plan para crear más.");
    expect(dataNodesRefusal(FREE, withDataNodes(5), 1)?.limit).toBe("nodesPerBoard");
  });

  it("refuses an edit that adds a data node over the limit and keeps a board that already exceeds it", () => {
    const over = withDataNodes(8);
    const store = new BoardStore(over);
    store.setGuard((before, after) => !editRefusal(FREE, before, after));
    expect(store.edit(addDataNode)).toEqual([]);
    expect(store.get()).toBe(over);
    store.edit((d) => {
      d.nodes.note.spec.text = "cambiada";
      d.nodes.n0.x = 40;
    });
    expect(store.get().nodes.note.spec.text).toBe("cambiada");
    store.edit((d) => {
      delete d.nodes.n7;
    });
    expect(dataNodeCount(store.get())).toBe(7);
    expect(store.canUndo && store.undo()).toBe(true);
    expect(dataNodeCount(store.get())).toBe(8);

    const room = new BoardStore(withDataNodes(4));
    room.setGuard((before, after) => !editRefusal(FREE, before, after));
    expect(room.edit(addDataNode).length).toBeGreaterThan(0);
    expect(dataNodeCount(room.get())).toBe(5);
  });

  it("applies the last known plan when the platform cannot be read", () => {
    const store = memory();
    expect(planInForce(store, "norte", null)).toEqual({ plan: null, stale: true });
    expect(planInForce(store, "norte", FREE)).toEqual({ plan: FREE, stale: false });
    expect(planInForce(store, "norte", null)).toEqual({ plan: FREE, stale: true });
    expect(lastPlan(store, "sur")).toBeNull();
    store.set("trama:plan:sur", "{no es json");
    expect(lastPlan(store, "sur")).toBeNull();
  });

  it("raises the refresh of new queries to the plan's floor, never lowers it", () => {
    expect(refreshFloor(FREE)).toBe(60);
    const t = withRefreshFloor(geoTemplate(0, 0, 1), refreshFloor(FREE));
    expect(Object.values(t.queries).map((q) => q.refresh.everySeconds)).toEqual([60, 300, 600]);
    expect(Object.values(geoTemplate(0, 0, 1).queries)[0].refresh.everySeconds).toBe(30);
  });
});
