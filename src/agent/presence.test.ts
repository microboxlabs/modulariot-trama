import { describe, expect, it } from "vitest";
import { produce } from "immer";
import { emptyBoard } from "../board/document";
import { GONE_MS, PresenceHub, SETTLE_MS, onStart, sessionLabel, type PresenceEvent } from "./presence";

const doc = produce(emptyBoard("Prueba"), (d) => {
  d.id = "b1";
  d.queries.q1 = { connectionId: "c1", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 }, title: "Tratamientos" };
  d.nodes.nq = { id: "nq", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {}, queryId: "q1" };
});

const ev = (e: Partial<PresenceEvent>): PresenceEvent => ({ id: 1, phase: "start", tool: "board_get", client: "claude-code", ...e });

describe("onStart", () => {
  it("reads name the node and query runs find the query node that holds the text", () => {
    expect(onStart(ev({ tool: "live_node_read", boardId: "b1", nodeIds: ["nq"] }), doc)).toEqual({
      state: "reading", label: "leyendo «Tratamientos»", target: { nodes: ["nq"] }, scan: true,
    });
    expect(onStart(ev({ tool: "query_run", connectionId: "c1", text: " select 1 " }), doc).target).toEqual({ nodes: ["nq"] });
    expect(onStart(ev({ tool: "query_run", connectionId: "other" }), doc).target).toBeNull();
  });

  it("patches target the nodes that exist and focus keeps its note", () => {
    expect(onStart(ev({ tool: "board_patch", boardId: "b1", nodeIds: ["nq", "ref"] }), doc)).toMatchObject({ state: "editing", target: { nodes: ["nq"] } });
    expect(onStart(ev({ tool: "board_focus", boardId: "b1", note: "Reviso", region: { x: 0, y: 0, w: 10, h: 10 } }), doc)).toMatchObject({
      label: "Reviso", target: { region: { x: 0, y: 0, w: 10, h: 10 } },
    });
    expect(onStart(ev({ tool: "board_patch", boardId: "other", nodeIds: ["nq"] }), doc).target).toBeNull();
  });
});

describe("sessionLabel", () => {
  it("anticipates a board change from the hook's tool name", () => {
    expect(sessionLabel({ status: "working", app: "claude-code", tool: "mcp__trama__board_patch" })).toEqual({ state: "thinking", label: "preparando un cambio" });
    expect(sessionLabel({ status: "working", app: "claude-code", tool: "Bash" })).toEqual({ state: "thinking", label: "pensando" });
    expect(sessionLabel({ status: "done", app: "claude-code", text: null })).toBeNull();
  });
});

describe("PresenceHub", () => {
  it("follows a call from start to idle and then away", () => {
    let now = 1000;
    const hub = new PresenceHub(() => doc, () => now);
    hub.event(ev({ tool: "live_node_read", boardId: "b1", nodeIds: ["nq"] }));
    let [p] = hub.list();
    expect(p).toMatchObject({ agent: "Claude Code", app: "claude-code", state: "reading", calls: 1, boardId: "b1" });
    hub.event(ev({ phase: "end", tool: "live_node_read", ok: true }));
    expect(hub.list()[0]).toMatchObject({ state: "reading", calls: 0, scan: false });
    now += SETTLE_MS;
    hub.tick();
    expect(hub.list()[0].state).toBe("idle");
    now += GONE_MS;
    hub.tick();
    expect(hub.list()).toEqual([]);
    p = hub.get("Claude Code")!;
    expect(p).toBeUndefined();
  });

  it("keeps one cursor per app and reports failed patches", () => {
    const hub = new PresenceHub(() => doc, () => 5);
    hub.event(ev({ client: "codex-mcp-client", tool: "board_patch" }));
    hub.event(ev({ client: "claude-code", tool: "board_get" }));
    hub.event(ev({ client: "codex-mcp-client", tool: "board_patch", phase: "end", ok: false, error: "revision_conflict" }));
    expect(hub.list().map((p) => [p.agent, p.label])).toEqual([
      ["Codex", "no se aplicó el cambio"],
      ["Claude Code", "leyendo la pizarra"],
    ]);
  });

  it("session hooks show thinking between calls but never over a call or a playback", () => {
    let now = 0;
    const hub = new PresenceHub(() => doc, () => now);
    hub.session("Claude Code", { status: "working", app: "claude-code", tool: "Read" });
    expect(hub.list()[0]).toMatchObject({ state: "thinking", label: "pensando" });
    hub.event(ev({ tool: "board_patch" }));
    hub.session("Claude Code", { status: "working", app: "claude-code", tool: null });
    expect(hub.list()[0].label).toBe("editando");
    hub.event(ev({ tool: "board_patch", phase: "end", ok: true }));
    hub.step("Claude Code", "redimensionando", { nodes: ["nq"] }, 2000);
    hub.session("Claude Code", { status: "working", app: "claude-code", tool: null });
    expect(hub.list()[0].label).toBe("redimensionando");
    now = 2500;
    hub.session("Claude Code", { status: "working", app: "claude-code", tool: null });
    expect(hub.list()[0].label).toBe("pensando");
    hub.session("Claude Code", { status: "done", app: "claude-code", text: null });
    expect(hub.list()[0].state).toBe("idle");
  });

  it("keeps the last actions, newest first", () => {
    let now = 0;
    const hub = new PresenceHub(() => doc, () => now);
    for (let i = 0; i < 25; i++) {
      now = i;
      hub.record({ agent: "Codex", text: `paso ${i}`, boardId: "b1", ids: [] });
    }
    expect(hub.history()).toHaveLength(20);
    expect(hub.history()[0]).toMatchObject({ text: "paso 24", app: "codex" });
  });
});
