import { describe, expect, it } from "vitest";
import { emptyBoard, summarize, type BoardDoc } from "../board/document";
import { BoardStore } from "../board/store";
import { AgentDispatcher, describe as describeStep, type AgentEdit, type AgentHost, type Reply } from "./agent";
import { planPatch, revision } from "./patch";
import { parsePlan } from "../platform/plan";

function fakeHost() {
  const disk = new Map<string, BoardDoc>();
  const edits: AgentEdit[] = [];
  let shown: BoardStore | null = null;
  const host: AgentHost = {
    project: () => ({ id: "p1", name: "Uno", path: "/home/ana/Trama/Uno" }),
    projectAt: (dir) =>
      dir?.startsWith("/home/ana/Trama/Uno") ? { id: "p1", name: "Uno", path: "/home/ana/Trama/Uno" }
      : dir?.startsWith("/home/ana/Trama/Dos") ? { id: "p2", name: "Dos", path: "/home/ana/Trama/Dos" }
      : null,
    list: async () => [...disk.values()].map(summarize),
    current: () => shown,
    load: async (id) => {
      const d = disk.get(id);
      if (!d) throw new Error("missing");
      return d;
    },
    save: async (doc) => void disk.set(doc.id, doc),
    remove: async (id, verify) => {
      verify(disk.get(id) ?? null);
      disk.delete(id);
      if (shown?.get().id === id) shown = null;
      return true;
    },
    open: async (id) => (shown = new BoardStore(disk.get(id)!)),
    show: async (doc) => {
      disk.set(doc.id, doc);
      return (shown = new BoardStore(doc));
    },
    onCall: () => {},
    onEdit: (e) => void edits.push(e),
    connections: async () => [{ id: "c1", kind: "SQL" }],
    liveRead: async () => ({
      key: "k", status: "vivo", paused: false, everySeconds: 10, origin: "live", readingAt: new Date().toISOString(),
      reading: { columns: ["ts", "v"], rows: Array.from({ length: 80 }, (_, i) => ({ ts: new Date(Date.UTC(2026, 10, 29, 10, i)).toISOString(), v: String(i) })), at: "", rowCount: 80, truncated: false },
    }),
  };
  return { host, disk, edits, shown: () => shown };
}

const ok = (r: Reply) => {
  if ("error" in r) throw new Error(JSON.stringify(r.error));
  return r.ok as Record<string, unknown>;
};
const code = (r: Reply) => ("error" in r ? r.error.code : "ok");

describe("AgentDispatcher", () => {
  it("reads whether a board is shared, never more", async () => {
    const { host } = fakeHost();
    const d = new AgentDispatcher(host);
    const created = ok(await d.handle({ tool: "board_create", args: { title: "Ideas" }, client: "claude-code" }));
    const id = created.boardId as string;
    expect(ok(await d.handle({ tool: "board_share_status", args: { boardId: id }, client: "claude-code" }))).toEqual({ boardId: id, shared: false });
    const shared = new AgentDispatcher({ ...host, shareStatus: async () => ({ shareId: "S", url: "https://x/S", access: "enlace", invites: 2, version: 3, updatedAt: "t" }) });
    expect(ok(await shared.handle({ tool: "board_share_status", args: { boardId: id }, client: "claude-code" }))).toMatchObject({ shared: true, shareId: "S", access: "enlace", version: 3 });
    for (const tool of ["share_publish", "board_unshare", "share_access"]) expect(code(await d.handle({ tool, args: { boardId: id }, client: "claude-code" }))).toBe("unknown_tool");
  });

  it("creates, patches and reads a board shown in the window", async () => {
    const { host, edits, shown } = fakeHost();
    const d = new AgentDispatcher(host);
    const created = ok(await d.handle({ tool: "board_create", args: { title: "Ideas" }, client: "claude-code" }));
    const res = ok(
      await d.handle({
        tool: "board_patch",
        client: "claude-code",
        args: {
          boardId: created.boardId,
          ifMatch: created.revision,
          ops: [
            { op: "add_node", ref: "a", x: 0, y: 0, text: "A" },
            { op: "add_node", ref: "b", x: 300, y: 0, text: "B" },
            { op: "add_edge", from: "a", to: "b" },
          ],
        },
      }),
    );
    expect(Object.keys(res.created as object)).toEqual(["a", "b"]);
    expect(shown()!.peekUndo()).toEqual({ agent: "Claude Code", summary: "Añadió 2 notas y conectó 1 par" });
    expect(edits.at(-1)?.touched).toHaveLength(2);
    const got = ok(await d.handle({ tool: "board_get", args: { boardId: created.boardId }, client: "x" }));
    expect(got.revision).toBe(res.revision);
    expect(Object.keys((got.board as BoardDoc).nodes)).toHaveLength(2);
  });

  it("rejects a stale revision with the current one", async () => {
    const { host } = fakeHost();
    const d = new AgentDispatcher(host);
    const created = ok(await d.handle({ tool: "board_create", args: { title: "Ideas" }, client: "x" }));
    const store = host.current()!;
    store.edit((doc) => void (doc.title = "Cambiada por la persona"));
    const r = await d.handle({
      tool: "board_patch",
      client: "x",
      args: { boardId: created.boardId, ifMatch: created.revision, ops: [{ op: "set_title", title: "Otra" }] },
    });
    expect(r).toEqual({
      error: expect.objectContaining({ code: "revision_conflict", currentRevision: revision(store.get()) }),
    });
    expect(store.get().title).toBe("Cambiada por la persona");
  });

  it("patches a board that is not open by saving it", async () => {
    const { host, disk } = fakeHost();
    const doc = emptyBoard("Guardada");
    disk.set(doc.id, doc);
    const d = new AgentDispatcher(host);
    const r = ok(
      await d.handle({
        tool: "board_patch",
        client: "x",
        args: { boardId: doc.id, ifMatch: revision(doc), ops: [{ op: "add_node", x: 0, y: 0, text: "hola" }] },
      }),
    );
    expect(r.open).toBe(false);
    expect(Object.keys(disk.get(doc.id)!.nodes)).toHaveLength(1);
  });

  it("refuses ids that are not board ids and unknown boards", async () => {
    const d = new AgentDispatcher(fakeHost().host);
    expect(code(await d.handle({ tool: "board_get", args: { boardId: "../../etc/passwd" }, client: "x" }))).toBe("invalid_arguments");
    expect(code(await d.handle({ tool: "board_get", args: { boardId: "b_nope" }, client: "x" }))).toBe("board_not_found");
    expect(code(await d.handle({ tool: "board_delete", args: {}, client: "x" }))).toBe("invalid_arguments");
    expect(code(await d.handle({ tool: "board_create", args: { title: "" }, client: "x" }))).toBe("invalid_arguments");
  });

  it("deletes only the board and revision the agent read", async () => {
    const { host, disk } = fakeHost();
    const d = new AgentDispatcher(host);
    const board = emptyBoard("Duplicada");
    const other = emptyBoard(board.title);
    disk.set(board.id, board);
    disk.set(other.id, other);
    const remove = (ifMatch?: string) => d.handle({ tool: "board_delete", args: { boardId: board.id, ifMatch }, client: "x" });
    expect(code(await remove())).toBe("invalid_arguments");
    expect(code(await remove("stale"))).toBe("revision_conflict");
    expect([...disk.keys()]).toEqual([board.id, other.id]);

    expect(ok(await remove(revision(board)))).toEqual({ boardId: board.id, deleted: true });
    expect(code(await remove(revision(board)))).toBe("board_not_found");
    expect([...disk.keys()]).toEqual([other.id]);
  });

  it("preserves a newer saved board when the open board has an older revision", async () => {
    const { host, disk } = fakeHost();
    const doc = emptyBoard("Abierta");
    await host.show(doc);
    const stored = { ...doc, title: "Guardada por otro editor" };
    disk.set(doc.id, stored);
    const result = await new AgentDispatcher(host).handle({
      tool: "board_delete", args: { boardId: doc.id, ifMatch: revision(doc) }, client: "x",
    });
    expect(result).toEqual({ error: expect.objectContaining({ code: "revision_conflict", currentRevision: revision(stored) }) });
    expect(disk.get(doc.id)).toEqual(stored);
  });

  it("returns every invalid operation and changes nothing", async () => {
    const { host } = fakeHost();
    const d = new AgentDispatcher(host);
    const created = ok(await d.handle({ tool: "board_create", args: { title: "Ideas" }, client: "x" }));
    const r = await d.handle({
      tool: "board_patch",
      client: "x",
      args: {
        boardId: created.boardId,
        ifMatch: created.revision,
        ops: [{ op: "add_node", x: 0, y: 0, text: "ok" }, { op: "add_edge", from: "n_x", to: "n_y" }],
      },
    });
    expect(code(r)).toBe("invalid_patch");
    expect("error" in r && (r.error.problems as unknown[]).length).toBe(2);
    expect(host.current()!.canUndo).toBe(false);
  });
});

describe("describe", () => {
  it("summarises a step in Spanish", () => {
    const doc = emptyBoard();
    const r = planPatch(doc, [{ op: "set_title", title: "x" }, { op: "add_node", x: 0, y: 0, text: "" }]);
    if ("problems" in r) throw new Error();
    expect(describeStep(r.plan)).toBe("Añadió 1 nota y renombró la pizarra");
  });
});

describe("projects", () => {
  it("drains in-flight calls and rejects new calls while the project is paused", async () => {
    const { host, disk } = fakeHost();
    const d = new AgentDispatcher(host);
    let finishWrite!: () => void;
    const write = new Promise<void>((resolve) => { finishWrite = resolve; });
    const show = host.show;
    host.show = async (doc) => {
      await write;
      return show(doc);
    };
    const create = { tool: "board_create", args: { title: "Ideas" }, client: "x" };
    const pending = d.handle(create);
    const paused = d.pause().then(() => expect(disk.size).toBe(1));
    expect(code(await d.handle(create))).toBe("project_busy");
    finishWrite();
    await paused;
    expect(code(await pending)).toBe("ok");
    d.resume();
    expect(code(await d.handle(create))).toBe("ok");
  });

  it("refuses an agent working inside another Trama project and names the open one", async () => {
    const d = new AgentDispatcher(fakeHost().host);
    const r = await d.handle({ tool: "board_list", args: {}, client: "x", cwd: "/home/ana/Trama/Dos/trabajo" });
    expect(r).toEqual({
      error: expect.objectContaining({ code: "wrong_project", openProject: { name: "Uno", path: "/home/ana/Trama/Uno" } }),
    });
  });

  it("serves agents in the open project or outside any project, and reports the project", async () => {
    const d = new AgentDispatcher(fakeHost().host);
    for (const cwd of ["/home/ana/Trama/Uno", "/", undefined]) {
      const r = ok(await d.handle({ tool: "board_list", args: {}, client: "x", cwd }));
      expect(r.project).toEqual({ name: "Uno", path: "/home/ana/Trama/Uno" });
    }
  });
});

describe("queries and live nodes through the dispatcher", () => {
  it("checks the query, creates its node and a view, and reads a bounded sample from either", async () => {
    const { host } = fakeHost();
    const d = new AgentDispatcher(host);
    const call = (tool: string, args: Record<string, unknown>) => d.handle({ tool, args, client: "claude-code" });
    const created = ok(await call("board_create", { title: "Planta" }));
    const boardId = created.boardId as string;
    const bad = await call("board_patch", { boardId, ifMatch: created.revision, ops: [{ op: "add_query", connectionId: "otra", statement: "select 1" }] });
    expect(code(bad)).toBe("invalid_patch");
    const patched = ok(await call("board_patch", {
      boardId,
      ifMatch: created.revision,
      ops: [
        { op: "add_query", ref: "q", connectionId: "c1", statement: "select ts, v from t" },
        { op: "add_node", ref: "qn", kind: "query", x: 0, y: 0, queryId: "q" },
        { op: "add_node", ref: "n", kind: "live", x: 400, y: 0, view: { kind: "indicator", spec: { value: "v", time: "ts" } } },
        { op: "add_edge", from: "qn", to: "n" },
      ],
    }));
    const { n: nodeId, qn } = patched.created as Record<string, string>;
    const read = ok(await call("live_node_read", { boardId, nodeId }));
    expect(read).toMatchObject({ kind: "live", queryNodeId: qn, status: "vivo", columns: ["ts", "v"], rowCount: 80, truncated: true, query: { statement: "select ts, v from t" } });
    expect(read.rows as unknown[]).toHaveLength(50);
    expect(read.summary).toMatch(/^Indicador «v»: 79/);
    const source = ok(await call("live_node_read", { boardId, nodeId: qn, limit: 500 }));
    expect(source).toMatchObject({ kind: "query", views: [nodeId], rowCount: 80 });
    expect(source.rows as unknown[]).toHaveLength(80);
    expect(code(await call("live_node_read", { boardId, nodeId, secret: 1 }))).toBe("invalid_arguments");
    expect(code(await call("live_node_read", { boardId, nodeId: "n_nope" }))).toBe("node_not_found");
    const got = ok(await call("board_get", { boardId }));
    expect(Object.keys((got.board as { queries: object }).queries)).toHaveLength(1);
  });
});

describe("plan limits through MCP", () => {
  const FREE = parsePlan({ tier: "FREE", limits: { boards: 2, nodesPerBoard: 2, minRefreshSeconds: 60 } });
  const dataNode = (ref: string) => [
    { op: "add_query", ref: `q${ref}`, connectionId: "c1", statement: "select 1" },
    { op: "add_node", ref: `n${ref}`, kind: "query", x: 0, y: 0, queryId: `q${ref}` },
  ];

  function limited(boards: number) {
    const fake = fakeHost();
    const d = new AgentDispatcher({ ...fake.host, plan: () => FREE, boardCount: async () => boards });
    const call = (tool: string, args: Record<string, unknown>) => d.handle({ tool, args, client: "claude-code" });
    return { ...fake, call };
  }

  it("refuses board_create at the board limit with the limit and the plan, and creates nothing", async () => {
    const { call, disk } = limited(2);
    const r = await call("board_create", { title: "Otra" });
    expect(r).toEqual({ error: expect.objectContaining({ code: "plan_limit", limit: "boards", allowed: 2, plan: "Free" }) });
    expect("error" in r && r.error.message).toMatch(/Free plan of the active organization allows 2 boards/);
    expect(JSON.stringify(r)).not.toMatch(/norte|sur|org:/);
    expect(disk.size).toBe(0);
    expect(code(await limited(1).call("board_create", { title: "Una" }))).toBe("ok");
  });

  it("refuses a patch that adds data nodes over the limit and leaves the board as it was", async () => {
    const { call, shown } = limited(0);
    const created = ok(await call("board_create", { title: "Flota" }));
    const boardId = created.boardId as string;
    const two = ok(await call("board_patch", { boardId, ifMatch: created.revision, ops: [...dataNode("a"), ...dataNode("b")] }));
    const before = shown()!.get();
    const r = await call("board_patch", { boardId, ifMatch: two.revision, ops: [...dataNode("c"), { op: "add_node", ref: "t", x: 0, y: 0, text: "nota" }] });
    expect(r).toEqual({ error: expect.objectContaining({ code: "plan_limit", limit: "nodesPerBoard", allowed: 2, plan: "Free" }) });
    expect(shown()!.get()).toBe(before);
    expect(code(await call("board_patch", { boardId, ifMatch: two.revision, ops: [{ op: "add_node", ref: "t", x: 0, y: 0, text: "nota" }] }))).toBe("ok");
  });

  it("reports a plan_limit when the window's board refuses the edit", async () => {
    const fake = fakeHost();
    let plan: ReturnType<typeof parsePlan> = null;
    const d = new AgentDispatcher({ ...fake.host, plan: () => plan });
    const call = (tool: string, args: Record<string, unknown>) => d.handle({ tool, args, client: "claude-code" });
    const created = ok(await call("board_create", { title: "Flota" }));
    fake.shown()!.setGuard(() => {
      plan = FREE;
      return false;
    });
    const r = await call("board_patch", { boardId: created.boardId, ifMatch: created.revision, ops: [...dataNode("a"), ...dataNode("b"), ...dataNode("c")] });
    expect(code(r)).toBe("plan_limit");
    expect(fake.edits.filter((e) => e.summary !== "Creó «Flota»")).toEqual([]);
  });

  it("holds new queries to the plan's refresh floor", async () => {
    const { call, shown } = limited(0);
    const created = ok(await call("board_create", { title: "Flota" }));
    const boardId = created.boardId as string;
    const fast = await call("board_patch", { boardId, ifMatch: created.revision, ops: [{ ...dataNode("a")[0], everySeconds: 10 }, dataNode("a")[1]] });
    expect(fast).toEqual({ error: expect.objectContaining({ code: "invalid_patch", problems: expect.arrayContaining([expect.objectContaining({ code: "plan_limit", index: 0 })]) }) });
    ok(await call("board_patch", { boardId, ifMatch: created.revision, ops: dataNode("a") }));
    expect(Object.values(shown()!.get().queries)[0].refresh.everySeconds).toBe(60);
  });
});
