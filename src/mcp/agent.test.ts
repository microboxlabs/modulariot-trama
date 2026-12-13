import { describe, expect, it } from "vitest";
import { emptyBoard, summarize, type BoardDoc } from "../board/document";
import { BoardStore } from "../board/store";
import { AgentDispatcher, describe as describeStep, type AgentEdit, type AgentHost, type Reply } from "./agent";
import { planPatch, revision } from "./patch";
import { parsePlan } from "../platform/plan";
import type { Connection } from "../dashboard/server";
import { PrepClient } from "../prep/client";
import type { PrepTransport } from "../prep/transport";
import type { PrepState, Recipe } from "../prep/types";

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
  it("requires a plan when access to the workspace is blocked", async () => {
    const { host, disk } = fakeHost();
    let required = true;
    const dispatcher = new AgentDispatcher({ ...host, planRequired: () => required });
    const call = { tool: "board_create", args: { title: "Ideas" }, client: "x" };
    expect(code(await dispatcher.handle(call))).toBe("plan_required");
    expect(disk.size).toBe(0);
    required = false;
    expect(code(await dispatcher.handle(call))).toBe("ok");
  });

  it("opens a connection on its credential form, or its details, and refuses unknown ids", async () => {
    const { host } = fakeHost();
    const opened: [string, string][] = [];
    const pg = { id: "c1", name: "Ventas", type: "POSTGRESQL", origin: "local", credential: null, status: "missing_credential" } as unknown as Connection;
    const withCredential = { ...pg, id: "c2", credential: { ref: "k1", name: "k", kind: "USERNAME_PASSWORD" }, status: "active" } as unknown as Connection;
    const d = new AgentDispatcher({
      ...host,
      connection: async (id) => [pg, withCredential].find((c) => c.id === id) ?? null,
      openConnection: (id, focus) => opened.push([id, focus]),
    });
    const call = (args: Record<string, unknown>) => d.handle({ tool: "connection_open", args, client: "claude-code" });
    expect(ok(await call({ connectionId: "c1" }))).toEqual({ connectionId: "c1", name: "Ventas", opened: "credential", hasCredential: false, status: "missing_credential", credentialKind: "USERNAME_PASSWORD" });
    expect(ok(await call({ connectionId: "c2" }))).toMatchObject({ opened: "details", hasCredential: true });
    expect(ok(await call({ connectionId: "c2", focus: "credential" }))).toMatchObject({ opened: "credential" });
    expect(opened).toEqual([["c1", "credential"], ["c2", "details"], ["c2", "credential"]]);
    expect(code(await call({ connectionId: "nope" }))).toBe("connection_not_found");
    expect(code(await call({ connectionId: "c1", focus: "secret" }))).toBe("invalid_arguments");
    expect(code(await call({ connectionId: "c1", password: "x" }))).toBe("invalid_arguments");
    expect(opened).toHaveLength(3);
  });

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
  const STARTER = parsePlan({ status: "ACTIVE", offer: { code: "STARTER", name: "Starter" }, limits: { members: 1, sharedBoards: 3, invitedReaders: 10, minRefreshSeconds: 60 }, features: {} });
  const dataNode = (ref: string) => [
    { op: "add_query", ref: `q${ref}`, connectionId: "c1", statement: "select 1" },
    { op: "add_node", ref: `n${ref}`, kind: "query", x: 0, y: 0, queryId: `q${ref}` },
  ];

  function limited() {
    const fake = fakeHost();
    const d = new AgentDispatcher({ ...fake.host, plan: () => STARTER });
    const call = (tool: string, args: Record<string, unknown>) => d.handle({ tool, args, client: "claude-code" });
    return { ...fake, call };
  }

  it("creates boards and data nodes with no count limit", async () => {
    const { call, shown } = limited();
    const created = ok(await call("board_create", { title: "Flota" }));
    const many = Array.from({ length: 12 }, (_, i) => dataNode(String(i))).flat();
    ok(await call("board_patch", { boardId: created.boardId, ifMatch: created.revision, ops: many }));
    expect(Object.keys(shown()!.get().queries)).toHaveLength(12);
  });

  it("holds new queries to the plan's refresh floor", async () => {
    const { call, shown } = limited();
    const created = ok(await call("board_create", { title: "Flota" }));
    const boardId = created.boardId as string;
    const fast = await call("board_patch", { boardId, ifMatch: created.revision, ops: [{ ...dataNode("a")[0], everySeconds: 10 }, dataNode("a")[1]] });
    expect(fast).toEqual({ error: expect.objectContaining({ code: "invalid_patch", problems: expect.arrayContaining([expect.objectContaining({ code: "plan_limit", index: 0 })]) }) });
    expect(JSON.stringify(fast)).toMatch(/Starter plan/);
    ok(await call("board_patch", { boardId, ifMatch: created.revision, ops: dataNode("a") }));
    expect(Object.values(shown()!.get().queries)[0].refresh.everySeconds).toBe(60);
  });
});

describe("prep tools", () => {
  function prepBoard(): BoardDoc {
    const doc = emptyBoard("Viajes");
    doc.nodes.n_src = { id: "n_src", kind: "source", x: 0, y: 0, w: 280, h: 120, z: 1, spec: { name: "viajes_tms", title: "Viajes del TMS", origin: { type: "file" } } };
    doc.nodes.n_tab = { id: "n_tab", kind: "table", x: 400, y: 0, w: 280, h: 120, z: 2, spec: { name: "viajes", description: "Viajes del mes" } };
    doc.edges.e1 = { id: "e1", from: "n_src", to: "n_tab" };
    return doc;
  }

  function setup() {
    const { host, disk } = fakeHost();
    const doc = prepBoard();
    disk.set(doc.id, doc);
    const calls: unknown[][] = [];
    const state = (board: string): PrepState => ({
      board,
      engine: "ready",
      nodes: {
        n_src: { status: "done", quality: "complete", rowsOut: 120, load: { id: "l1", file: "viajes.csv" } },
        n_tab: { status: "error", rowsIn: 120, rowsOut: 120, rowsLeftOut: 0, duplicates: 0, checks: [{ ok: true, failing: 0 }, { ok: false, failing: 3 }], error: { code: "check_failed", message: "A check failed" } },
      },
      run: { id: "r1", status: "done", pass: "complete", order: ["n_src", "n_tab"], startedAt: "2026-12-13T10:00:00Z", finishedAt: "2026-12-13T10:00:06.42Z" },
    });
    const transport = {
      listen: async () => () => {},
      listenProgress: async () => () => {},
      state: async (_p: string, r: Recipe) => state(r.board),
      run: async (...a: unknown[]) => (calls.push(["run", ...a]), { runId: "r2" }),
      loadFile: async (_p: string, r: Recipe, ...a: unknown[]) => (calls.push(["load", ...a]), state(r.board)),
      fileProfile: async (...a: unknown[]) => (calls.push(["profile", ...a]), { format: "csv", headerRow: 1, encoding: "latin-1", delimiter: ";", columns: [], rows: 9, preview: Array.from({ length: 9 }, (_, i) => [i]) }),
      rows: async (...a: unknown[]) => (calls.push(["rows", ...a]), { columns: [{ name: "x", type: "number", engineType: "BIGINT" }], rows: [{ x: 1 }], total: 1 }),
      tables: async () => [{ name: "viajes", description: "Viajes del mes", board: doc.id, node: "n_tab", columns: [], rows: 118, bytes: 900, quality: "complete", recipe: "abc", publishedAt: "", checks: [] }],
    } as unknown as PrepTransport;
    const prep = PrepClient.create(transport, "p1");
    const d = new AgentDispatcher({ ...host, prep: () => prep });
    const call = (tool: string, args: Record<string, unknown>) => d.handle({ tool, args, client: "claude-code" });
    return { doc, call, calls };
  }

  it("answers the status of each prep node in a few fields", async () => {
    const { doc, call } = setup();
    expect(ok(await call("prep_status", { boardId: doc.id }))).toEqual({
      boardId: doc.id,
      engine: "ready",
      nodes: [
        { id: "n_src", name: "viajes_tms", title: "Viajes del TMS", kind: "source", status: "done", quality: "complete", rowsOut: 120 },
        { id: "n_tab", name: "viajes", kind: "table", status: "error", rowsIn: 120, rowsOut: 120, leftOut: 0, duplicates: 0, failedChecks: [{ index: 1, failing: 3 }], error: { code: "check_failed", message: "A check failed" } },
      ],
      run: { id: "r1", status: "done", pass: "complete", seconds: 6.4 },
    });
  });

  it("passes paths relative to the project, run options and row pages through, within their limits", async () => {
    const { doc, call, calls } = setup();
    const profile = ok(await call("prep_file_profile", { path: "trabajo/viajes.csv", options: { headerRow: 2 } }));
    expect([profile.encoding, profile.delimiter, (profile.preview as unknown[]).length]).toEqual(["latin-1", ";", 5]);
    expect(calls[0]).toEqual(["profile", "p1", { path: "trabajo/viajes.csv" }, { headerRow: 2 }]);
    expect(code(await call("prep_file_profile", { path: "a.csv", options: { headerRow: 0 } }))).toBe("invalid_arguments");
    await call("prep_load_file", { boardId: doc.id, nodeId: "n_src", path: "adjuntos/v.csv" });
    expect(calls[1]).toEqual(["load", "n_src", { path: "adjuntos/v.csv" }]);
    expect(ok(await call("prep_run", { boardId: doc.id, reload: ["n_src"] }))).toEqual({ boardId: doc.id, runId: "r2" });
    expect((calls[2][3] as object)).toEqual({ reload: ["n_src"] });
    expect(ok(await call("prep_rows", { boardId: doc.id, nodeId: "n_tab", tab: "check:1", limit: 200 }))).toEqual({ columns: [{ name: "x", type: "number" }], rows: [{ x: 1 }], offset: 0, total: 1 });
    expect(calls[3]).toEqual(["rows", "p1", doc.id, "n_tab", "check:1", 0, 200]);
    expect(code(await call("prep_rows", { boardId: doc.id, nodeId: "n_tab", limit: 201 }))).toBe("invalid_arguments");
    expect(code(await call("prep_rows", { boardId: doc.id, nodeId: "n_tab", tab: "todo" }))).toBe("invalid_arguments");
    expect(ok(await call("prep_tables", {}))).toEqual({ tables: [{ name: "viajes", description: "Viajes del mes", board: doc.id, node: "n_tab", columns: [], rows: 118, quality: "complete", publishedAt: "", checks: [] }] });
  });

  it("refuses a board without prep nodes and passes engine errors on with their code", async () => {
    const { host, disk } = fakeHost();
    const plain = emptyBoard("Sin datos");
    disk.set(plain.id, plain);
    const transport = { listen: async () => () => {}, listenProgress: async () => () => {}, fileProfile: async () => Promise.reject(JSON.stringify({ code: "not_allowed", message: "The file is outside the project folder" })) } as unknown as PrepTransport;
    const d = new AgentDispatcher({ ...host, prep: () => PrepClient.create(transport, "p1") });
    expect(code(await d.handle({ tool: "prep_status", args: { boardId: plain.id }, client: "x" }))).toBe("no_prep");
    expect(code(await d.handle({ tool: "prep_file_profile", args: { path: "../fuera.csv" }, client: "x" }))).toBe("not_allowed");
    expect(code(await new AgentDispatcher(host).handle({ tool: "prep_tables", args: {}, client: "x" }))).toBe("unsupported");
  });
});
