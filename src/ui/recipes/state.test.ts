import { describe, expect, it } from "vitest";
import type { PrepState } from "../../prep/types";
import type { CatalogRecipe, InstallResult, InstalledRecipe } from "../../recipes/types";
import { boardToOpen, createdBoards, errorText, initialState, installRequest, liveEntry, loadErrorText, reduce, runEnded, type Action, type ConnectionChoice, type RecipesState } from "./state";

const DAMAGED = "No se pudo leer recetas.json de este proyecto. Revisa el archivo o bórralo para empezar de nuevo.";

const RECIPE: CatalogRecipe = {
  id: "ventas",
  version: "1.0.0",
  title: "Ventas por región",
  summary: "Ventas del mes por región.",
  questions: ["¿Qué región vende más?"],
  systems: [
    { role: "crm", type: "POSTGRESQL", label: "CRM", requires: ["Tabla oportunidades"] },
    { role: "erp", type: "MYSQL", label: "ERP", requires: [] },
    { role: "metas", type: "FILE", label: "Planilla de metas", requires: [] },
  ],
  parameters: [
    { name: "desde", type: "date", title: "Desde", default: "2026-01-01" },
    { name: "minimo", type: "number", title: "Monto mínimo", default: 1000 },
    { name: "region", type: "text", title: "Región", default: null },
    { name: "cerradas", type: "boolean", title: "Solo cerradas", default: true },
  ],
  tables: [{ name: "ve_ventas", title: "Ventas", description: "" }],
  boards: ["Ventas por región", "Vendedores"],
  controls: [{ id: "sin-region", title: "Sin región", says: "Ventas sin región.", severity: "aviso" }],
  readme: "",
};

const CONNECTIONS: ConnectionChoice[] = [
  { id: "pg1", name: "CRM principal", type: "POSTGRESQL" },
  { id: "my1", name: "ERP", type: "MYSQL" },
  { id: "my2", name: "ERP de prueba", type: "MYSQL" },
];

const run = (actions: Action[], from: RecipesState = initialState) => actions.reduce(reduce, from);
const loaded: Action = { type: "loaded", catalog: [RECIPE], installed: [] };

const result = (runId: string | null, boardIds = ["b1", "b2"]): InstallResult => ({
  installed: { recipeId: "ventas", version: "1.0.0", bindings: {}, parameters: {}, prepBoardId: "prep", boardIds, controlsBoardId: "ctl", installedAt: "" },
  runId,
});

describe("recipe dialog state", () => {
  it("goes from the list to a recipe, its install form and back", () => {
    const detail = run([loaded, { type: "connections", list: CONNECTIONS }, { type: "open", id: "ventas" }]);
    expect(detail.view).toEqual({ kind: "detail", id: "ventas" });
    const form = reduce(detail, { type: "install" });
    expect(form.view).toEqual({ kind: "install", id: "ventas" });
    expect(reduce(form, { type: "back" }).view).toEqual({ kind: "detail", id: "ventas" });
    expect(run([{ type: "back" }, { type: "back" }], form).view).toEqual({ kind: "list" });
    expect(reduce(form, { type: "list" }).view).toEqual({ kind: "list" });
  });

  it("fills the form with the defaults and the only connection of each type", () => {
    const s = run([loaded, { type: "connections", list: CONNECTIONS }, { type: "open", id: "ventas" }, { type: "install" }]);
    expect(s.form).toEqual({
      connections: { crm: "pg1", erp: "" },
      parameters: { desde: "2026-01-01", minimo: "1000", region: "", cerradas: true },
    });
  });

  it("picks a connection created while the dialog was waiting, and keeps a chosen one", () => {
    const s = run([loaded, { type: "connections", list: [CONNECTIONS[1], CONNECTIONS[2]] }, { type: "open", id: "ventas" }, { type: "install" }, { type: "pick", role: "erp", connectionId: "my2" }]);
    expect(s.form.connections).toEqual({ crm: "", erp: "my2" });
    const added = reduce(s, { type: "connections", list: [CONNECTIONS[1], CONNECTIONS[2], { id: "pg2", name: "CRM nuevo", type: "POSTGRESQL" }] });
    expect(added.form.connections).toEqual({ crm: "pg2", erp: "my2" });
    const removed = reduce(added, { type: "connections", list: [CONNECTIONS[0], CONNECTIONS[1]] });
    expect(removed.form.connections).toEqual({ crm: "pg1", erp: "my1" });
  });

  it("builds the install request from the form, or says what is missing", () => {
    const s = run([loaded, { type: "connections", list: CONNECTIONS }, { type: "open", id: "ventas" }, { type: "install" }]);
    expect(installRequest(RECIPE, s.form)).toEqual({ problems: { erp: "Elige una conexión de ERP." } });
    const ready = run([{ type: "pick", role: "erp", connectionId: "my1" }, { type: "set", name: "minimo", value: "2500,5" }, { type: "set", name: "cerradas", value: false }], s);
    expect(installRequest(RECIPE, ready.form)).toEqual({
      request: { recipeId: "ventas", connections: { crm: "pg1", erp: "my1" }, parameters: { desde: "2026-01-01", minimo: 2500.5, region: "", cerradas: false } },
    });
    const wrong = run([{ type: "set", name: "minimo", value: "mucho" }, { type: "set", name: "desde", value: "" }], ready);
    expect(installRequest(RECIPE, wrong.form)).toEqual({ problems: { minimo: "Escribe un número.", desde: "Escribe un valor." } });
  });

  it("records the installation and keeps the form while an install fails", () => {
    const form = run([loaded, { type: "connections", list: CONNECTIONS }, { type: "open", id: "ventas" }, { type: "install" }]);
    const busy = reduce(form, { type: "installing" });
    expect(reduce(busy, { type: "back" })).toBe(busy);
    expect(reduce(busy, { type: "list" })).toBe(busy);
    const failed = reduce(busy, { type: "installFailed", message: "No." });
    expect([failed.phase, failed.view, failed.form]).toEqual([{ kind: "failed", message: "No." }, form.view, form.form]);
    const done = reduce(busy, { type: "installed", result: result("r1") });
    expect(done.phase).toEqual({ kind: "prep", result: result("r1") });
    expect(done.installed).toEqual([result("r1").installed]);
  });

  it("counts a recipe as installed while one of its boards exists", () => {
    const entry: InstalledRecipe = result(null).installed;
    expect(liveEntry("ventas", [entry], new Set(["b2"]))).toBe(entry);
    expect(liveEntry("ventas", [entry], new Set(["otra"]))).toBeNull();
    expect(liveEntry("otra", [entry], new Set(["b2"]))).toBeNull();
  });

  it("names the boards an install creates", () => {
    expect(createdBoards(RECIPE)).toEqual(["Preparación · Ventas por región", "Ventas por región", "Vendedores", "Controles · Ventas por región"]);
    expect(createdBoards({ ...RECIPE, controls: [] })).toHaveLength(3);
  });

  it("says why an install failed in the person's words", () => {
    expect(errorText({ code: "missing_connection", message: "", label: "CRM" }, RECIPE)).toBe("Elige una conexión de CRM.");
    expect(errorText({ code: "table_name_taken", message: "", tables: [{ name: "ve_ventas", board: "b" }] }, RECIPE)).toBe("Otra pizarra del proyecto ya publica la tabla «ve_ventas».");
    expect(errorText({ code: "table_name_taken", message: "", tables: [{ name: "a" }, { name: "b" }, { name: "a" }] }, RECIPE)).toBe("Otras pizarras del proyecto ya publican las tablas «a», «b».");
    expect(errorText({ code: "already_installed", message: "" }, RECIPE)).toBe("«Ventas por región» ya está instalada en este proyecto.");
    expect(errorText({ code: "internal", message: "disco lleno" }, RECIPE)).toBe("No se pudo instalar la receta: disco lleno");
    expect(errorText({ code: "bad_json", message: "recetas.json of the project is not valid JSON" }, RECIPE)).toBe(DAMAGED);
    expect(loadErrorText({ code: "bad_json", message: "recetas.json of the project is not valid JSON" })).toBe(DAMAGED);
    expect(loadErrorText({ code: "internal", message: "sin respuesta" })).toBe("No se pudo leer el catálogo de recetas: sin respuesta");
  });

  it("opens the first analysis board after a clean run, else the preparation board", () => {
    const state = (status: "running" | "done" | "error", nodes: PrepState["nodes"] = {}, id = "r1"): PrepState => ({
      board: "prep", engine: "ready", nodes, run: { id, status, pass: "complete", order: [], startedAt: "" },
    });
    expect(runEnded(result("r1"), state("running"))).toBe(false);
    expect(runEnded(result("r1"), state("done", {}, "r0"))).toBe(false);
    expect(runEnded(result("r1"), state("done"))).toBe(true);
    expect(runEnded(result(null), undefined)).toBe(true);
    expect(boardToOpen(result("r1"), state("done", { a: { status: "done" } }))).toBe("b1");
    expect(boardToOpen(result("r1"), state("done", { a: { status: "waiting_file" } }))).toBe("prep");
    expect(boardToOpen(result("r1"), state("error"))).toBe("prep");
    expect(boardToOpen(result(null), undefined)).toBe("prep");
    expect(boardToOpen(result("r1", []), state("done"))).toBe("prep");
  });
});
