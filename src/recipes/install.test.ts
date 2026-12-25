import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { emptyBoard, type BoardDoc } from "../board/document";
import { checkOps } from "../mcp/recipes";
import { applyPlan, planPatch, revision, type Catalog } from "../mcp/patch";
import { installRecipe, type InstallDeps } from "./install";
import { SAMPLE, SAMPLE_CONNECTED } from "./sample";
import { catalogOf, expandPackage, type RawPackage } from "./simulated";
import type { InstallRequest, InstalledRecipe, RecipeBackend } from "./types";

const PACKAGE: RawPackage = {
  manifest: {
    format: 1,
    id: "pedidos-atrasados",
    version: "1.2.0",
    title: "Pedidos atrasados",
    summary: "Qué pedidos llegan tarde y a qué clientes.",
    questions: ["¿Qué pedidos llegaron tarde?"],
    systems: [
      { role: "erp", type: "POSTGRESQL", label: "ERP de pedidos", requires: ["Tabla pedidos"] },
      { role: "metas", type: "FILE", label: "Planilla de metas", requires: ["Una fila por cliente"] },
    ],
    parameters: [
      { name: "desde", type: "date", title: "Desde", default: "2026-01-01" },
      { name: "tolerancia", type: "number", title: "Días de tolerancia", default: 2 },
    ],
    sources: [
      { name: "rp_pedidos", title: "Pedidos", system: "erp", statement: "select * from pedidos where fecha >= '{{desde}}'", expects: [{ name: "pedido", type: "text" }] },
      { name: "rp_metas", title: "Metas", system: "metas", expects: [{ name: "cliente", type: "text" }, { name: "meta", type: "number" }], example: { rows: [["Ferretería Sur", 3]] } },
    ],
    steps: [{ name: "rp_atrasos", title: "Atrasos", technique: "join", says: "Une pedidos y metas.", inputs: ["rp_pedidos", "rp_metas"], code: "pasos/atrasos.sql", main: "rp_pedidos" }],
    tables: [{ name: "rp_entregas", title: "Entregas", input: "rp_atrasos", description: "Una fila por pedido." }],
    boards: ["pizarras/1-atrasos.json", "pizarras/2-montos.json"],
    controls: [{ id: "atraso-largo", title: "Atrasos largos", says: "Pedidos con más de 10 días de atraso.", severity: "aviso", sql: "select pedido from rp_entregas where dias > 10", key: ["pedido"], message: "El pedido {pedido} va tarde." }],
  },
  files: {
    "LEEME.md": "## Qué responde\n\nQué pedidos llegan tarde.",
    "pasos/atrasos.sql": "select p.*, m.meta from rp_pedidos p join rp_metas m using (cliente) where dias > {{tolerancia}}",
    "pizarras/1-atrasos.json": {
      title: "Atrasos por cliente",
      ops: [
        { op: "add_query", ref: "q", connectionId: "proyecto", statement: "select cliente, count(*) as n from rp_entregas group by cliente" },
        { op: "add_node", ref: "n", kind: "query", x: 0, y: 0, queryId: "q" },
        { op: "add_node", ref: "v", kind: "live", x: 400, y: 0, view: { kind: "ranking", spec: { key: "cliente", value: "n" } } },
        { op: "add_edge", from: "n", to: "v" },
      ],
    },
    "pizarras/2-montos.json": { title: "Montos", ops: [{ op: "add_node", kind: "note", x: 0, y: 0, text: "Montos" }] },
  },
};

const CATALOG: Catalog = new Map([["proyecto", "SQL"], ["pg1", "SQL"], ["pg2", "SQL"]]);
const CONNECTIONS = [{ id: "pg1", type: "POSTGRESQL" }, { id: "my1", type: "MYSQL" }];
const REQUEST: InstallRequest = { recipeId: "pedidos-atrasados", connections: { erp: "pg1" }, parameters: { tolerancia: 3 } };
const NOW = "2026-12-23T10:00:00.000Z";

function setup(pkg: RawPackage = PACKAGE, installed: InstalledRecipe[] = []) {
  const disk = new Map<string, BoardDoc>();
  const log: string[] = [];
  const written: InstalledRecipe[][] = [];
  const fail: { patch?: string; write?: boolean; run?: boolean } = {};
  const tables: { name: string; board: string }[] = [];
  const backend: RecipeBackend = {
    catalog: async () => [catalogOf(pkg)],
    expand: async ({ connections, parameters }) => expandPackage(pkg, { connections, parameters }),
    readInstalled: async () => installed,
    writeInstalled: async (entries) => {
      if (fail.write) throw new Error("disk full");
      log.push("write recetas.json");
      written.push(entries);
    },
  };
  const deps: InstallDeps = {
    backend,
    connection: async (id) => CONNECTIONS.find((c) => c.id === id) ?? null,
    tables: async () => tables,
    boardExists: async (id) => disk.has(id),
    check: async (ops) => checkOps(ops, CATALOG, null),
    create: async (title) => {
      const doc = emptyBoard(title);
      disk.set(doc.id, doc);
      log.push(`create ${title}`);
      return { boardId: doc.id, revision: revision(doc) };
    },
    patch: async (id, ifMatch, ops) => {
      const doc = disk.get(id)!;
      if (revision(doc) !== ifMatch) throw new Error("revision_conflict");
      if (fail.patch === doc.title) throw { reply: { error: { code: "invalid_patch", message: "bad" } } };
      const planned = planPatch(doc, ops, undefined, CATALOG, null);
      if ("problems" in planned) throw new Error(JSON.stringify(planned.problems));
      const after = produce(doc, (d) => applyPlan(d, planned.plan));
      disk.set(id, after);
      log.push(`patch ${doc.title} (${ops.length})`);
      return { revision: revision(after), created: planned.plan.created };
    },
    remove: async (id, ifMatch) => {
      if (revision(disk.get(id)!) !== ifMatch) throw new Error("revision_conflict");
      log.push(`remove ${disk.get(id)!.title}`);
      disk.delete(id);
    },
    runPrep: async (id) => {
      if (fail.run) throw { reply: { error: { code: "engine_missing", message: "Install the engine." } } };
      log.push(`run ${disk.get(id)!.title}`);
      return { runId: "run1" };
    },
    now: () => NOW,
  };
  return { deps, disk, log, written, fail, tables };
}

const codeOf = (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code ?? String(e));
const nodesOf = (doc: BoardDoc, kind: string) => Object.values(doc.nodes).filter((n) => n.kind === kind);

describe("installRecipe", () => {
  it("creates the preparation board, the analysis boards and the controls board in order, records them and starts the run", async () => {
    const { deps, disk, log, written } = setup();
    const result = await installRecipe(REQUEST, deps);
    expect(log).toEqual([
      "create Preparación · Pedidos atrasados",
      "patch Preparación · Pedidos atrasados (10)",
      "create Atrasos por cliente",
      "patch Atrasos por cliente (4)",
      "create Montos",
      "patch Montos (1)",
      "create Controles · Pedidos atrasados",
      "patch Controles · Pedidos atrasados (5)",
      "write recetas.json",
      "run Preparación · Pedidos atrasados",
    ]);
    const [prep, atrasos, montos, controls] = [...disk.values()];
    expect(result).toEqual({
      installed: {
        recipeId: "pedidos-atrasados",
        version: "1.2.0",
        bindings: { erp: "pg1" },
        parameters: { desde: "2026-01-01", tolerancia: 3 },
        prepBoardId: prep.id,
        boardIds: [atrasos.id, montos.id],
        controlsBoardId: controls.id,
        installedAt: NOW,
      },
      runId: "run1",
    });
    expect(written).toEqual([[result.installed]]);
  });

  it("builds the preparation board from the bindings and parameters", async () => {
    const { deps, disk } = setup();
    const { installed } = await installRecipe(REQUEST, deps);
    const prep = disk.get(installed.prepBoardId)!;
    const [query] = Object.values(prep.queries);
    expect([query.connectionId, query.statement]).toEqual(["pg1", "select * from pedidos where fecha >= '2026-01-01'"]);
    const sources = Object.fromEntries(nodesOf(prep, "source").map((n) => [n.spec.name, n.spec.origin]));
    expect(sources).toEqual({ rp_pedidos: { type: "query" }, rp_metas: { type: "file" } });
    const [step] = nodesOf(prep, "step");
    expect(step.spec.code).toBe("select p.*, m.meta from rp_pedidos p join rp_metas m using (cliente) where dias > 3");
    expect(nodesOf(prep, "table").map((n) => n.spec.name)).toEqual(["rp_entregas"]);
    const name = (id: string) => prep.nodes[id].spec.name ?? prep.nodes[id].kind;
    expect(Object.values(prep.edges).map((e) => `${name(e.from)}>${name(e.to)}`).sort()).toEqual(["query>rp_pedidos", "rp_atrasos>rp_entregas", "rp_metas>rp_atrasos", "rp_pedidos>rp_atrasos"]);
    const x = (n: string) => Object.values(prep.nodes).find((v) => v.spec.name === n)!.x;
    expect(x("rp_pedidos")).toBeLessThan(x("rp_atrasos"));
    expect(x("rp_atrasos")).toBeLessThan(x("rp_entregas"));
    const controls = disk.get(installed.controlsBoardId!)!;
    expect(nodesOf(controls, "live").map((n) => n.view?.kind)).toEqual(["table"]);
    expect(nodesOf(controls, "live")[0].view?.spec).toMatchObject({ key: "pedido", formats: [{ column: "pedido", display: "code" }] });
    expect(Object.values(controls.queries).map((q) => [q.connectionId, q.statement])).toEqual([["proyecto", "select pedido from rp_entregas where dias > 10"]]);
  });

  it("shows the columns of a control under its labels, and its key as a code", () => {
    const control = { ...PACKAGE.manifest.controls[0], sql: "select pedido, dias from rp_entregas where dias > 10", labels: { pedido: "Pedido", dias: "Días de atraso" } };
    const { controls } = expandPackage({ ...PACKAGE, manifest: { ...PACKAGE.manifest, controls: [control] } }, { connections: { erp: "pg1" }, parameters: {} });
    expect(controls!.ops[1]).toMatchObject({ statement: 'select "pedido" as "Pedido", "dias" as "Días de atraso" from (\nselect pedido, dias from rp_entregas where dias > 10\n)' });
    expect(controls!.ops[3]).toMatchObject({ view: { kind: "table", spec: { label: "Atrasos largos", key: "Pedido", formats: [{ column: "Pedido", rules: [], display: "code", tone: false }] } } });
    expect(checkOps(controls!.ops, CATALOG, null)).toEqual([]);
  });

  it("sends more than 200 operations in several patches and carries their refs over", async () => {
    const notes = Array.from({ length: 210 }, (_, i) => ({ op: "add_node", ref: `n${i}`, kind: "note", x: i * 10, y: 0, text: `${i}` }));
    const edges = [{ op: "add_edge", from: "n0", to: "n209" }, { op: "add_edge", from: "n1", to: "n2" }];
    const pkg = { ...PACKAGE, files: { ...PACKAGE.files, "pizarras/2-montos.json": { title: "Montos", ops: [...notes, ...edges] } } };
    const { deps, disk, log } = setup(pkg);
    const { installed } = await installRecipe(REQUEST, deps);
    expect(log.filter((l) => l.startsWith("patch Montos"))).toEqual(["patch Montos (200)", "patch Montos (12)"]);
    const montos = disk.get(installed.boardIds[1])!;
    expect(Object.keys(montos.nodes)).toHaveLength(210);
    const text = (id: string) => montos.nodes[id].spec.text;
    expect(Object.values(montos.edges).map((e) => `${text(e.from)}>${text(e.to)}`)).toEqual(["0>209", "1>2"]);
  });

  it("leaves the project's boards as they were", async () => {
    const { deps, disk } = setup();
    const before = emptyBoard("Ventas");
    before.nodes.a = { id: "a", kind: "note", x: 0, y: 0, w: 200, h: 100, z: 1, spec: { text: "Mía" } };
    disk.set(before.id, before);
    await installRecipe(REQUEST, deps);
    expect(disk.get(before.id)).toBe(before);
    expect(disk.size).toBe(5);
  });

  it("refuses a recipe the catalog does not have", async () => {
    const { deps, disk } = setup();
    expect(await codeOf(installRecipe({ ...REQUEST, recipeId: "nada" }, deps))).toBe("recipe_not_found");
    expect(disk.size).toBe(0);
  });

  it("refuses a role without a connection, an unknown connection and a connection of another type", async () => {
    const { deps, disk } = setup();
    const err = await installRecipe({ ...REQUEST, connections: {} }, deps).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "missing_connection", extra: { role: "erp", type: "POSTGRESQL", label: "ERP de pedidos" } });
    expect(await codeOf(installRecipe({ ...REQUEST, connections: { erp: "nada" } }, deps))).toBe("missing_connection");
    expect(await codeOf(installRecipe({ ...REQUEST, connections: { erp: "my1" } }, deps))).toBe("missing_connection");
    expect(await codeOf(installRecipe({ ...REQUEST, connections: { erp: "pg1", metas: "pg1" } }, deps))).toBe("invalid_arguments");
    expect(disk.size).toBe(0);
  });

  it("refuses a table name another board publishes or declares", async () => {
    const { deps, disk, tables } = setup();
    const other = emptyBoard("Otra");
    disk.set(other.id, other);
    tables.push({ name: "rp_entregas", board: other.id });
    const err = await installRecipe(REQUEST, deps).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "table_name_taken", extra: { tables: [{ name: "rp_entregas", board: other.id }] } });
    expect(disk.size).toBe(1);
  });

  it("takes the table names a deleted board published", async () => {
    const { deps, disk, tables } = setup();
    tables.push({ name: "rp_entregas", board: "b_eliminada" });
    const { installed } = await installRecipe(REQUEST, deps);
    expect(nodesOf(disk.get(installed.prepBoardId)!, "table").map((n) => n.spec.name)).toEqual(["rp_entregas"]);
  });

  it("refuses a recipe installed in the project while one of its boards exists, and replaces a stale entry", async () => {
    const board = emptyBoard("Atrasos por cliente");
    const entry: InstalledRecipe = { recipeId: "pedidos-atrasados", version: "1.0.0", bindings: {}, parameters: {}, prepBoardId: "b_gone", boardIds: [board.id], controlsBoardId: null, installedAt: "2026-12-01T00:00:00Z" };
    const other: InstalledRecipe = { ...entry, recipeId: "otra", boardIds: [] };
    const live = setup(PACKAGE, [entry, other]);
    live.disk.set(board.id, board);
    const err = await installRecipe(REQUEST, live.deps).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "already_installed", extra: { installed: entry } });
    expect(live.disk.size).toBe(1);

    const stale = setup(PACKAGE, [entry, other]);
    const { installed } = await installRecipe(REQUEST, stale.deps);
    expect(stale.written).toEqual([[other, installed]]);
  });

  it("checks parameter values against their types and fills in the defaults", async () => {
    const { deps } = setup();
    const wrong: InstallRequest["parameters"][] = [{ tolerancia: "3" }, { desde: "01-01-2026" }, { desde: "2026-02-31x" }, { desde: "2026-02-30" }, { otra: 1 }];
    for (const parameters of wrong) {
      expect(await codeOf(installRecipe({ ...REQUEST, parameters }, deps))).toBe("invalid_arguments");
    }
    const { installed } = await installRecipe({ ...REQUEST, parameters: {} }, deps);
    expect(installed.parameters).toEqual({ desde: "2026-01-01", tolerancia: 2 });
  });

  it("refuses a recipe whose boards break the board rules before creating any", async () => {
    const pkg = { ...PACKAGE, files: { ...PACKAGE.files, "pizarras/2-montos.json": { title: "Montos", ops: [{ op: "add_node", kind: "nube", x: 0, y: 0 }] } } };
    const { deps, disk } = setup(pkg);
    const err = await installRecipe(REQUEST, deps).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "invalid_recipe", extra: { board: 2 } });
    expect(disk.size).toBe(0);
  });

  it("removes the boards it created when a patch or recetas.json fails", async () => {
    const patching = setup();
    patching.fail.patch = "Montos";
    expect(await installRecipe(REQUEST, patching.deps).catch((e: { reply: { error: { code: string } } }) => e.reply.error.code)).toBe("invalid_patch");
    expect(patching.log.filter((l) => l.startsWith("remove"))).toEqual(["remove Montos", "remove Atrasos por cliente", "remove Preparación · Pedidos atrasados"]);
    expect([patching.disk.size, patching.written.length]).toEqual([0, 0]);

    const writing = setup();
    writing.fail.write = true;
    await expect(installRecipe(REQUEST, writing.deps)).rejects.toThrow("disk full");
    expect(writing.disk.size).toBe(0);
  });

  it("keeps the installation when the preparation cannot start", async () => {
    const { deps, disk, written, fail } = setup();
    fail.run = true;
    const result = await installRecipe(REQUEST, deps);
    expect(result).toMatchObject({ runId: null, prepError: { code: "engine_missing", message: "Install the engine." } });
    expect([disk.size, written.length]).toEqual([4, 1]);
  });

  it("expands the browser samples into boards that pass the board rules", () => {
    const connections = { ventas: "pg1", metas: "pg2" };
    for (const pkg of [SAMPLE, SAMPLE_CONNECTED]) {
      const { prep, boards, controls } = expandPackage(pkg, { connections, parameters: { tolerancia: 2, desde: "2026-12-01" } });
      for (const t of [prep, ...boards, ...(controls ? [controls] : [])]) expect([t.title, checkOps(t.ops, CATALOG, null)]).toEqual([t.title, []]);
    }
  });
});
