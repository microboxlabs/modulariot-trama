import { describe, expect, it } from "vitest";
import { emptyBoard, summarize, type BoardDoc } from "../board/document";
import { BoardStore } from "../board/store";
import type { Connection } from "../dashboard/server";
import { PrepClient } from "../prep/client";
import type { PrepTransport } from "../prep/transport";
import { SAMPLE } from "../recipes/sample";
import { catalogOf, simulatedRecipes, type RawPackage } from "../recipes/simulated";
import { AgentDispatcher, type AgentEdit, type AgentHost, type Reply } from "./agent";
import { revision } from "./patch";

const ERP: RawPackage = {
  manifest: {
    ...SAMPLE.manifest,
    id: "ventas-erp",
    title: "Ventas del ERP",
    systems: [{ role: "erp", type: "POSTGRESQL", label: "ERP", requires: [] }],
    sources: [{ name: "ve_ventas", title: "Ventas", system: "erp", statement: "select * from ventas", expects: [{ name: "total", type: "number" }] }],
    steps: [],
    tables: [{ name: "ve_tabla", title: "Ventas", input: "ve_ventas", description: "Ventas" }],
    boards: [],
    controls: [],
    parameters: [],
  },
  files: {},
};

function memory() {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), items };
}

function setup() {
  const disk = new Map<string, BoardDoc>();
  const edits: AgentEdit[] = [];
  const runs: string[] = [];
  const store = memory();
  const opened = emptyBoard("Mía");
  disk.set(opened.id, opened);
  let shown: BoardStore | null = new BoardStore(opened);
  const shows: string[] = [];
  const published: { name: string; board: string }[] = [];
  const transport = {
    listen: async () => () => {},
    listenProgress: async () => () => {},
    run: async (_p: string, r: { board: string }) => (runs.push(r.board), { runId: "r9" }),
    tables: async () => published.map(({ name, board }) => ({ name, board, node: "n", description: "", columns: [], rows: 1, bytes: 1, quality: "complete", recipe: "x", publishedAt: "", checks: [] })),
  } as unknown as PrepTransport;
  const prep = PrepClient.create(transport, "p1");
  const pg = { id: "pg1", name: "ERP", type: "POSTGRESQL" } as Connection;
  const host: AgentHost = {
    project: () => ({ id: "p1", name: "Uno", path: "/home/ana/Trama/Uno" }),
    projectAt: () => null,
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
      return disk.delete(id);
    },
    open: async (id) => (shown = new BoardStore(disk.get(id)!)),
    show: async (doc) => {
      shows.push(doc.title);
      disk.set(doc.id, doc);
      return (shown = new BoardStore(doc));
    },
    onCall: () => {},
    onEdit: (e) => void edits.push(e),
    connections: async () => [{ id: "pg1", kind: "SQL" }, { id: "proyecto", kind: "SQL" }],
    connection: async (id) => (id === pg.id ? pg : null),
    liveRead: async () => null,
    prep: () => prep,
    recipes: () => simulatedRecipes("p1", [SAMPLE, ERP], store),
  };
  const d = new AgentDispatcher(host);
  const call = (tool: string, args: Record<string, unknown>) => d.handle({ tool, args, client: "claude-code" });
  return { call, disk, edits, runs, store, shows, opened, shown: () => shown, host, published };
}

const ok = (r: Reply) => {
  if ("error" in r) throw new Error(JSON.stringify(r.error));
  return r.ok as Record<string, unknown>;
};
const code = (r: Reply) => ("error" in r ? r.error.code : "ok");

describe("recipe tools", () => {
  it("lists the catalog and the recipes installed in the project", async () => {
    const { call } = setup();
    expect(ok(await call("recipe_list", {}))).toEqual({ recipes: [catalogOf(SAMPLE), catalogOf(ERP)], installed: [] });
    expect(code(await call("recipe_list", { id: "x" }))).toBe("invalid_arguments");
  });

  it("installs a recipe on boards it does not show, records it and runs its preparation", async () => {
    const { call, disk, edits, runs, store, shows, opened, shown } = setup();
    const result = ok(await call("recipe_install", { recipeId: SAMPLE.manifest.id, parameters: { tolerancia: 5 } }));
    const installed = result.installed as { prepBoardId: string; boardIds: string[]; controlsBoardId: string };
    expect(result.runId).toBe("r9");
    expect(runs).toEqual([installed.prepBoardId]);
    expect([...disk.values()].map((b) => b.title)).toEqual(["Mía", "Preparación · Entregas atrasadas (ejemplo)", "Entregas atrasadas", "Controles · Entregas atrasadas (ejemplo)"]);
    expect([shows, shown()?.get().id]).toEqual([[], opened.id]);
    expect(edits.filter((e) => e.summary.startsWith("Creó")).map((e) => [e.agent, e.boardId])).toEqual([
      ["Claude Code", installed.prepBoardId],
      ["Claude Code", installed.boardIds[0]],
      ["Claude Code", installed.controlsBoardId],
    ]);
    expect(edits.filter((e) => e.summary === "Instaló la receta «Entregas atrasadas (ejemplo)»")).toHaveLength(3);
    expect(JSON.parse(store.items.get("trama:recetas:p1")!)).toEqual({ format: 1, installed: [result.installed] });
    expect(ok(await call("recipe_list", {})).installed).toEqual([result.installed]);
    expect(code(await call("recipe_install", { recipeId: SAMPLE.manifest.id }))).toBe("already_installed");
  });

  it("answers missing_connection with the role to bind", async () => {
    const { call, disk } = setup();
    const reply = await call("recipe_install", { recipeId: "ventas-erp" });
    expect(reply).toMatchObject({ error: { code: "missing_connection", role: "erp", type: "POSTGRESQL", label: "ERP" } });
    expect(ok(await call("recipe_install", { recipeId: "ventas-erp", connections: { erp: "pg1" } })).runId).toBe("r9");
    expect(disk.size).toBe(2);
  });

  it("refuses a table name another board of the project publishes", async () => {
    const { call, disk, opened, published } = setup();
    published.push({ name: "ej_entregas", board: opened.id });
    expect(code(await call("recipe_install", { recipeId: SAMPLE.manifest.id }))).toBe("table_name_taken");
    expect(disk.size).toBe(1);
  });

  it("installs a recipe again after its boards were deleted, over the tables they published", async () => {
    const { call, disk, runs, published } = setup();
    const first = ok(await call("recipe_install", { recipeId: SAMPLE.manifest.id })).installed as { prepBoardId: string; boardIds: string[]; controlsBoardId: string };
    published.push({ name: "ej_entregas", board: first.prepBoardId });
    for (const id of [first.prepBoardId, ...first.boardIds, first.controlsBoardId]) ok(await call("board_delete", { boardId: id, ifMatch: revision(disk.get(id)!) }));
    const again = ok(await call("recipe_install", { recipeId: SAMPLE.manifest.id })).installed as { prepBoardId: string };
    expect(runs).toEqual([first.prepBoardId, again.prepBoardId]);
  });

  it("checks its arguments", async () => {
    const { call } = setup();
    expect(code(await call("recipe_install", {}))).toBe("invalid_arguments");
    expect(code(await call("recipe_install", { recipeId: "ventas-erp", connections: ["pg1"] }))).toBe("invalid_arguments");
    expect(code(await call("recipe_install", { recipeId: "ventas-erp", connections: { erp: 1 } }))).toBe("invalid_arguments");
    expect(code(await call("recipe_install", { recipeId: "ventas-erp", parameters: [] }))).toBe("invalid_arguments");
    expect(code(await call("recipe_install", { recipeId: "ventas-erp", boards: [] }))).toBe("invalid_arguments");
    expect(code(await call("recipe_install", { recipeId: "nada" }))).toBe("recipe_not_found");
  });

  it("answers bad_json in English for a damaged recetas.json", async () => {
    const { call, store } = setup();
    store.setItem("trama:recetas:p1", "{\"format\": 1,");
    expect(await call("recipe_list", {})).toMatchObject({ error: { code: "bad_json", message: expect.stringMatching(/^recetas\.json of the project is not valid JSON/) } });
    expect(code(await call("recipe_install", { recipeId: SAMPLE.manifest.id }))).toBe("bad_json");
  });

  it("answers unsupported without a recipe catalog", async () => {
    const { host } = setup();
    const d = new AgentDispatcher({ ...host, recipes: undefined });
    expect(code(await d.handle({ tool: "recipe_list", args: {}, client: "x" }))).toBe("unsupported");
  });
});
